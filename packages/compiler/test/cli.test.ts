import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { transformSync } from "esbuild";
import { describe, expect, test } from "vitest";
import {
  computeRunCacheKey,
  detectPackageManager,
  formatHumanDiagnostics,
  startPreviewServer,
} from "../src/cli.ts";
import { BUNDLED_CORE_ENTRY } from "../src/index.ts";
import {
  CLI_PATH,
  createTempDirFactory,
  parseNdjson,
  REPO_ROOT as ROOT,
  runCli,
  writeStrictConfig,
} from "./helpers.ts";

const GOOD_FILE = join(ROOT, "packages/compiler/test/fixtures/sample/good.ts");
const BAD_FILE = join(ROOT, "packages/compiler/test/fixtures/bad/bad.ts");

const makeTempDir = createTempDirFactory("triad-cli-");

describe("triad CLI (Stage 1A: check & explain)", () => {
  test("check passes good.ts and emits human & NDJSON diagnostics on bad.ts", async () => {
    const ok = await runCli(["check", GOOD_FILE]);
    expect(ok).toEqual({ code: 0, stdout: "", stderr: "" });

    const badText = await runCli(["check", BAD_FILE]);
    expect(badText.code).toBe(1);
    expect(badText.stderr).toBe("");
    expect(badText.stdout).toContain("E1001");
    expect(badText.stdout).toContain("E5002");

    const badJson = await runCli(["check", "--json", BAD_FILE]);
    expect(badJson.code).toBe(1);
    const items = parseNdjson<{ kind: string; code: string }>(badJson.stdout);
    expect(items.every((i) => i.kind === "diagnostic")).toBe(true);
    const codes = new Set(items.map((i) => i.code));
    expect([...codes]).toEqual(
      expect.arrayContaining(["E1001", "E1002", "E1004", "E1005", "E1006", "E1007", "E2002", "E2004", "E4006", "E5001", "E5002"]),
    );
    expect(items.some((i) => i.code.startsWith("TS"))).toBe(false);
  });

  test("check --fix repairs safe local var and same-primitive ==/!= while refusing unsafe JSON.parse, == null, and top-level var fixes", async () => {
    const dir = makeTempDir();
    const safeFile = join(dir, "fixme.ts");
    writeFileSync(
      safeFile,
      `export function fixable(a: number, b: number, s: string): boolean {
  var c = a;
  return c == b && a != 0 && s == "ok";
}
`,
    );

    const res = await runCli(["check", "--fix", "--json", safeFile]);
    expect(res.code).toBe(0);
    expect(res.stderr).toBe("");
    const lines = parseNdjson<{ kind: string; applied?: number }>(res.stdout);
    expect(lines).toEqual([{ kind: "fixed", file: safeFile, applied: 4 }]);

    const updated = readFileSync(safeFile, "utf8");
    expect(updated).toContain("let c = a;");
    expect(updated).toContain('c === b && a !== 0 && s === "ok"');

    // Unsafe fixes must NOT be auto-applied: JSON.parse, == null / != null / == undefined / != undefined, top-level var
    const unsafeFile = join(dir, "unsafe.ts");
    const unsafeSrc = `export var topV = 1;
export function unsafeFixes(x: string | null | undefined, u: unknown): boolean {
  const parsed: unknown = JSON.parse("1");
  void parsed;
  return x == null || x != null || x == undefined || x != undefined || u == 1;
}
`;
    writeFileSync(unsafeFile, unsafeSrc);

    const unsafeRes = await runCli(["check", "--fix", "--json", unsafeFile]);
    expect(unsafeRes.code).toBe(1);
    expect(readFileSync(unsafeFile, "utf8")).toBe(unsafeSrc);
    const unsafeItems = parseNdjson<{ kind: string; code?: string; fixes?: unknown[] }>(unsafeRes.stdout);
    expect(unsafeItems.some((i) => i.kind === "fixed")).toBe(false);
    expect(unsafeItems.every((i) => i.fixes === undefined)).toBe(true);
    const unsafeCodes = unsafeItems.map((i) => i.code);
    expect(unsafeCodes).toEqual(expect.arrayContaining(["E1001", "E5002", "E5001", "E1002"]));
  });

  test("check rejects non-.ts extensions (.js, .mts, .tsx, .txt, .d.ts, .c.d.ts) with CliError exit 2", async () => {
    const dir = makeTempDir();
    for (const name of ["a.js", "b.mts", "c.cts", "d.tsx", "e.txt", "f.d.ts", "g.c.d.ts"]) {
      const p = join(dir, name);
      writeFileSync(p, "export const x = 1;\n");
      const textRes = await runCli(["check", p]);
      expect(textRes.code).toBe(2);
      expect(textRes.stderr).toContain("unsupported file");

      const jsonRes = await runCli(["check", "--json", p]);
      expect(jsonRes.code).toBe(2);
      const errObj = JSON.parse(jsonRes.stderr.trim()) as { kind: string; code: string };
      expect(errObj.kind).toBe("error");
      expect(errObj.code).toBe("CLI_ERROR");
    }
  });

  test("explain outputs text and json entries and rejects unknown codes with exit 2", async () => {
    const textRes = await runCli(["explain", "E1005", "E7003", "T004"]);
    expect(textRes.code).toBe(0);
    expect(textRes.stderr).toBe("");
    expect(textRes.stdout).toContain("E1005 [P1]");
    expect(textRes.stdout).toContain("E7003 [P1]");
    expect(textRes.stdout).toContain("T004 [runtime]");

    const jsonRes = await runCli(["explain", "--json", "E5001"]);
    expect(jsonRes.code).toBe(0);
    const obj = JSON.parse(jsonRes.stdout.trim()) as { kind: string; code: string; phase: string };
    expect(obj.kind).toBe("explain");
    expect(obj.code).toBe("E5001");

    const e5002Res = await runCli(["explain", "E5002"]);
    expect(e5002Res.code).toBe(0);
    expect(e5002Res.stdout).toContain("'var'");

    const badCode = await runCli(["explain", "NO_SUCH_CODE"]);
    expect(badCode.code).toBe(2);

    const badFlag = await runCli(["explain", "--fix", "E1001"]);
    expect(badFlag.code).toBe(2);

    const missingFile = await runCli(["check", join(ROOT, "does-not-exist.ts")]);
    expect(missingFile.code).toBe(2);
  });

  test("explain includes bad/good examples for common codes and omits them elsewhere", async () => {
    const e1007 = await runCli(["explain", "--json", "E1007"]);
    expect(e1007.code).toBe(0);
    const o1007 = JSON.parse(e1007.stdout.trim()) as { examples?: { bad: string; good: string }[] };
    expect(o1007.examples?.length).toBeGreaterThan(0);
    for (const ex of o1007.examples ?? []) {
      expect(ex.bad.length).toBeGreaterThan(0);
      expect(ex.good.length).toBeGreaterThan(0);
    }

    const e5001 = await runCli(["explain", "--json", "E5001"]);
    const o5001 = JSON.parse(e5001.stdout.trim()) as { examples?: { bad: string; good: string }[] };
    expect(o5001.examples?.[0]?.bad).toContain("console.log");

    const text = await runCli(["explain", "E1007"]);
    expect(text.stdout).toContain("examples:");
    expect(text.stdout).toContain("bad:");
    expect(text.stdout).toContain("good:");

    const t004 = await runCli(["explain", "--json", "T004"]);
    expect(Object.hasOwn(JSON.parse(t004.stdout.trim()) as object, "examples")).toBe(false);
  });

  test("CLI subprocess runs cleanly with zero stderr noise", () => {
    const out = execFileSync(process.execPath, [CLI_PATH, "check", GOOD_FILE], {
      cwd: ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    expect(out).toBe("");
  });
});

describe("triad CLI (Stage 1B: test runner)", () => {
  test("triad test runs single/multiple files, emits text and NDJSON with summary, and handles failures", async () => {
    const dir = makeTempDir("triad-cli-test-");
    const passFile = join(dir, "pass.ts");
    const failFile = join(dir, "fail.ts");

    writeFileSync(
      passFile,
      `
import { requires, ensures, test, type Test } from "@kw4r3n/triad-core";

export function addPos(a: number, b: number): number {
  requires(a >= 0 && b >= 0);
  ensures((r: number) => r >= a && r >= b);
  return a + b;
}

test("adds positive numbers", (t: Test) => {
  t.eq(addPos(2, 3), 5);
});

test("traps negative", (t: Test) => {
  t.traps("T004", () => { addPos(-1, 2); });
});
`,
    );

    writeFileSync(
      failFile,
      `
import { test, type Test } from "@kw4r3n/triad-core";

test("will pass", (t: Test) => {
  t.ok(true);
});

test("will fail", (t: Test) => {
  t.eq(1 + 1, 3);
});
`,
    );

    // Passing text run
    const okText = await runCli(["test", passFile]);
    expect(okText.code).toBe(0);
    expect(okText.stderr).toBe("");
    expect(okText.stdout).toContain("ok adds positive numbers");
    expect(okText.stdout).toContain("ok traps negative");
    expect(okText.stdout).toContain("2 passed, 0 failed");

    // Passing NDJSON run
    const okJson = await runCli(["test", "--json", passFile]);
    expect(okJson.code).toBe(0);
    expect(okJson.stderr).toBe("");
    const okLines = parseNdjson(okJson.stdout);
    expect(okLines).toEqual([
      { kind: "test", file: passFile, name: "adds positive numbers", ok: true },
      { kind: "test", file: passFile, name: "traps negative", ok: true },
      { kind: "summary", passed: 2, failed: 0 },
    ]);

    // Multi-file with failure (NDJSON)
    const multiJson = await runCli(["test", "--json", passFile, failFile]);
    expect(multiJson.code).toBe(1);
    expect(multiJson.stderr).toBe("");
    const multiLines = parseNdjson(multiJson.stdout);
    const failEntry = multiLines.find((x) => x.kind === "test" && x.name === "will fail");
    expect(failEntry).toMatchObject({
      kind: "test",
      file: failFile,
      name: "will fail",
      ok: false,
      detail: { kind: "eq", actual: 2, expected: 3 },
    });
    expect((failEntry?.pos as { line?: number } | undefined)?.line).toBe(9);
    expect(multiLines.at(-1)).toEqual({ kind: "summary", passed: 3, failed: 1 });
  });

  test("triad test supports --all (with cross-file dedup) and --filter=<pat>", async () => {
    const dir = makeTempDir("triad-cli-all-");
    const shared = join(dir, "shared.ts");
    const entry1 = join(dir, "entry1.ts");
    const entry2 = join(dir, "entry2.ts");

    writeFileSync(
      shared,
      `
import { test, type Test } from "@kw4r3n/triad-core";
export function mul(a: number, b: number): number { return a * b; }
test("shared multiply", (t: Test) => { t.eq(mul(3, 4), 12); });
`,
    );
    writeFileSync(
      entry1,
      `
import { mul } from "./shared.ts";
import { test, type Test } from "@kw4r3n/triad-core";
test("entry1 alpha", (t: Test) => { t.eq(mul(2, 5), 10); });
test("entry1 beta", (t: Test) => { t.eq(mul(1, 1), 1); });
`,
    );
    writeFileSync(
      entry2,
      `
import { mul } from "./shared.ts";
import { test, type Test } from "@kw4r3n/triad-core";
test("entry2 gamma", (t: Test) => { t.eq(mul(6, 7), 42); });
`,
    );

    // Without --all: only entry1's tests run
    const noAll = await runCli(["test", "--json", entry1]);
    expect(noAll.code).toBe(0);
    const noAllNames = parseNdjson<{ kind: string; name?: string }>(noAll.stdout)
      .filter((x) => x.kind === "test")
      .map((x) => x.name);
    expect(noAllNames).toEqual(["entry1 alpha", "entry1 beta"]);

    // With --all across entry1 and entry2: shared runs ONCE (deduped!)
    const withAll = await runCli(["test", "--all", "--json", entry1, entry2]);
    expect(withAll.code).toBe(0);
    const allItems = parseNdjson<{ kind: string; name?: string; passed?: number; failed?: number }>(withAll.stdout);
    const allNames = allItems.filter((x) => x.kind === "test").map((x) => x.name);
    expect(allNames).toEqual(["shared multiply", "entry1 alpha", "entry1 beta", "entry2 gamma"]);
    expect(allItems.at(-1)).toEqual({ kind: "summary", passed: 4, failed: 0 });

    // --filter (case-insensitive substring)
    const filtered = await runCli(["test", "--filter=ALPHA", "--json", entry1]);
    expect(filtered.code).toBe(0);
    const filteredItems = parseNdjson(filtered.stdout);
    expect(filteredItems).toEqual([
      { kind: "test", file: entry1, name: "entry1 alpha", ok: true },
      { kind: "summary", passed: 1, failed: 0, skipped: 1 },
    ]);

    // --filter matching 0 tests still exits 0
    const zeroMatch = await runCli(["test", "--filter=nomatch", "--json", entry1]);
    expect(zeroMatch.code).toBe(0);
    expect(JSON.parse(zeroMatch.stdout.trim())).toEqual({
      kind: "summary",
      passed: 0,
      failed: 0,
      skipped: 2,
    });
  });

  test("triad test enforces exit codes: 1 on compile errors, 2 on CLI/extension/flag errors, 70 on internal errors", async () => {
    const dir = makeTempDir("triad-cli-codes-");

    // Non-.ts files -> exit 2
    for (const name of ["a.js", "b.mts", "c.d.ts", "d.c.d.ts", "e.txt"]) {
      const p = join(dir, name);
      writeFileSync(p, "export const x = 1;\n");
      const res = await runCli(["test", p]);
      expect(res.code).toBe(2);
      expect(res.stderr).toContain("unsupported file");
    }

    // Invalid flag combinations -> exit 2
    const goodTmp = join(dir, "ok.ts");
    writeFileSync(goodTmp, `import { test, type Test } from "@kw4r3n/triad-core"; test("ok", (t: Test) => { t.ok(true); });\n`);
    expect((await runCli(["test"])).code).toBe(2);
    expect((await runCli(["test", "--fix", goodTmp])).code).toBe(2);
    expect((await runCli(["test", "--filter=", goodTmp])).code).toBe(2);
    expect((await runCli(["check", "--all", goodTmp])).code).toBe(2);
    expect((await runCli(["check", "--filter=ok", goodTmp])).code).toBe(2);
    expect((await runCli(["explain", "--all", "E6001"])).code).toBe(2);
    expect((await runCli(["test", join(dir, "missing.ts")])).code).toBe(2);

    // Compile error -> exit 1 with diagnostic
    const badCompile = join(dir, "bad.ts");
    writeFileSync(
      badCompile,
      `import { test, type Test } from "@kw4r3n/triad-core"; export function f(): void { test("nested", (t: Test) => { t.ok(true); }); }\n`,
    );
    const compileRes = await runCli(["test", "--json", badCompile]);
    expect(compileRes.code).toBe(1);
    const compileItems = parseNdjson<{ kind: string; code?: string }>(compileRes.stdout);
    expect(compileItems.some((x) => x.kind === "diagnostic" && x.code === "E6003")).toBe(true);

    // Internal non-Trap error inside test -> exit 70
    const internalErr = join(dir, "internal.ts");
    writeFileSync(
      internalErr,
      `
import { test } from "@kw4r3n/triad-core";
test("boom non-trap", () => {
  const fn = (): void => { decodeURIComponent("%"); };
  fn();
});
`,
    );
    const errRes = await runCli(["test", "--json", internalErr]);
    expect(errRes.code).toBe(70);
    const errObj = JSON.parse(errRes.stderr.trim()) as { kind: string; code: string };
    expect(errObj.kind).toBe("error");
    expect(errObj.code).toBe("INTERNAL");
  });

  test("triad test CLI subprocess runs enum/param-props/contracts/using with zero stderr ExperimentalWarning", () => {
    const dir = makeTempDir("triad-cli-sub-");
    const file = join(dir, "sub.ts");
    writeFileSync(
      file,
      `
import { requires, ensures, invariant, test, type Test } from "@kw4r3n/triad-core";

enum Mode { Fast = "fast", Safe = "safe" }

class Runner {
  constructor(public readonly mode: Mode, private readonly limit: number) {
    requires(limit >= 0);
  }
  sum(): number {
    ensures((r: number) => r >= 0);
    let total = 0;
    for (let i = 0; i < this.limit; i += 1) {
      invariant(i >= 0 && i <= this.limit && total >= 0);
      total += i;
    }
    return total;
  }
}

test("subprocess clean", (t: Test) => {
  const disposed: string[] = [];
  {
    using _h = { [Symbol.dispose](): void { disposed.push("ok"); } };
    const r = new Runner(Mode.Fast, 5);
    t.eq(r.mode, Mode.Fast);
    t.eq(r.sum(), 10);
  }
  t.eq(disposed, ["ok"]);
});
`,
    );
    const res = spawnSync(process.execPath, [CLI_PATH, "test", "sub.ts"], {
      cwd: dir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    expect(res.status).toBe(0);
    expect(res.stderr).toBe("");
    expect(res.stdout).toContain("ok subprocess clean");
    expect(res.stdout).toContain("1 passed, 0 failed");
  });

  test("triad test real Node subprocess supports node_modules/@kw4r3n/triad-core (.ts and compiled .js+.d.ts), wildcard ESM npm exports, and multi-file diagnostic dedup", async () => {
    // 1. Project-local node_modules/@kw4r3n/triad-core with .ts entry in REAL Node subprocess (no ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING)
    const nmTsDir = makeTempDir("triad-cli-nm-ts-");
    const nmTsCore = join(nmTsDir, "node_modules", "@kw4r3n", "triad-core");
    const coreSrcDir = join(BUNDLED_CORE_ENTRY, "..");
    mkdirSync(join(nmTsCore, "src"), { recursive: true });
    writeFileSync(
      join(nmTsCore, "package.json"),
      JSON.stringify({
        name: "@kw4r3n/triad-core",
        type: "module",
        exports: { ".": "./src/index.ts", "./internal": "./src/internal.ts" },
      }),
    );
    for (const f of readdirSync(coreSrcDir).filter((x) => x.endsWith(".ts") && x !== "index.ts")) {
      writeFileSync(join(nmTsCore, "src", f), readFileSync(join(coreSrcDir, f), "utf8"));
    }
    writeFileSync(
      join(nmTsCore, "src", "index.ts"),
      `${readFileSync(BUNDLED_CORE_ENTRY, "utf8")}\nexport const NM_TAG = "ts-core";\n`,
    );
    const nmTsApp = join(nmTsDir, "app.ts");
    writeFileSync(
      nmTsApp,
      `import { NM_TAG, requires, test, type Test } from "@kw4r3n/triad-core";\nfunction f(x: number): number { requires(x > 0); return x; }\ntest("nm ts core", (t: Test) => { t.eq(NM_TAG, "ts-core"); t.traps("T004", () => { f(0); }); });\n`,
    );
    const nmTsRun = spawnSync(process.execPath, [CLI_PATH, "test", nmTsApp], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    expect(nmTsRun.status).toBe(0);
    expect(nmTsRun.stderr).toBe("");
    expect(nmTsRun.stdout).toContain("ok nm ts core");

    // 2. Compiled .js + .d.ts node_modules/@kw4r3n/triad-core AND wildcard/conditional ESM npm package in REAL Node subprocess
    const projDir = makeTempDir("triad-cli-esm-pkg-");
    const builtCore = join(projDir, "node_modules", "@kw4r3n", "triad-core");
    mkdirSync(join(builtCore, "dist"), { recursive: true });
    writeFileSync(
      join(builtCore, "package.json"),
      JSON.stringify({
        name: "@kw4r3n/triad-core",
        type: "module",
        exports: {
          ".": { types: "./dist/index.d.ts", import: "./dist/index.js" },
          "./internal": { import: "./dist/internal.js" },
        },
      }),
    );
    const { buildSync } = await import("esbuild");
    const coreJs = buildSync({
      entryPoints: [BUNDLED_CORE_ENTRY],
      bundle: true,
      format: "esm",
      platform: "node",
      target: "es2024",
      write: false,
    }).outputFiles![0]!.text;
    const coreInternalJs = buildSync({
      entryPoints: [join(coreSrcDir, "internal.ts")],
      bundle: true,
      format: "esm",
      platform: "node",
      target: "es2024",
      write: false,
    }).outputFiles![0]!.text;
    writeFileSync(join(builtCore, "dist", "index.js"), `${coreJs}\nexport const CORE_KIND = "built-js";\n`);
    writeFileSync(join(builtCore, "dist", "internal.js"), coreInternalJs);
    writeFileSync(
      join(builtCore, "dist", "index.d.ts"),
      `export interface Pos { readonly file: string; readonly line: number; readonly col: number; }
export type TrapCode = "T004" | "T005" | "T006" | "T010";
export declare function requires(cond: boolean, pos?: Pos): void;
export declare class Test { ok(c: boolean, pos?: Pos): void; eq<T>(a: T, b: T, pos?: Pos): void; traps(c: TrapCode, fn: () => void, pos?: Pos): void; }
export declare function test(name: string, fn: (t: Test) => void | Promise<void>, file?: string): void;
export declare const CORE_KIND: string;
`,
    );

    const esmPkg = join(projDir, "node_modules", "wild-esm");
    mkdirSync(join(esmPkg, "dist"), { recursive: true });
    writeFileSync(
      join(esmPkg, "package.json"),
      JSON.stringify({
        name: "wild-esm",
        type: "module",
        exports: {
          ".": { node: "./dist/node.mjs", import: "./dist/browser.mjs" },
          "./*": { types: "./dist/*.d.ts", import: "./dist/*.mjs" },
          "./private/*": null,
        },
      }),
    );
    writeFileSync(join(esmPkg, "dist", "node.mjs"), `export const TARGET = "node";\n`);
    writeFileSync(join(esmPkg, "dist", "browser.mjs"), `export const TARGET = "browser";\n`);
    writeFileSync(join(esmPkg, "dist", "index.d.ts"), `export declare const TARGET: string;\n`);
    writeFileSync(join(esmPkg, "dist", "ops.mjs"), `export function triple(n) { return n * 3; }\n`);
    writeFileSync(join(esmPkg, "dist", "ops.d.ts"), `export declare function triple(n: number): number;\n`);

    writeFileSync(
      join(projDir, "tsconfig.json"),
      JSON.stringify({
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
          paths: { "wild-esm": ["./node_modules/wild-esm/dist/index.d.ts"] },
        },
        include: ["./*.ts"],
      }),
    );
    const esmApp = join(projDir, "app.ts");
    writeFileSync(
      esmApp,
      `import { CORE_KIND, requires, test, type Test } from "@kw4r3n/triad-core";
import { TARGET } from "wild-esm";
import { triple } from "wild-esm/ops";
function checkN(n: number): number { requires(n > 0); return triple(n); }
test("built core + wildcard esm", (t: Test) => {
  t.eq(CORE_KIND, "built-js");
  t.eq(TARGET, "node");
  t.eq(checkN(7), 21);
  t.traps("T004", () => { checkN(0); });
});
`,
    );
    const esmRun = spawnSync(process.execPath, [CLI_PATH, "test", esmApp], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    expect(esmRun.status).toBe(0);
    expect(esmRun.stderr.replace(/^context canceled\r?\n/gm, "")).toBe("");
    expect(esmRun.stdout).toContain("ok built core + wildcard esm");

    // 3. Multi-file diagnostic deduplication when sharing a broken dependency
    const dedupDir = makeTempDir("triad-cli-dedup-");
    const sharedBad = join(dedupDir, "shared-bad.ts");
    const f1 = join(dedupDir, "f1.ts");
    const f2 = join(dedupDir, "f2.ts");
    writeFileSync(sharedBad, `export function bad(): number { var x = 1; return x; }\n`);
    writeFileSync(f1, `import { bad } from "./shared-bad.ts"; export const a = bad();\n`);
    writeFileSync(f2, `import { bad } from "./shared-bad.ts"; export const b = bad();\n`);
    const dedupRes = await runCli(["test", "--json", f1, f2]);
    expect(dedupRes.code).toBe(1);
    const dedupItems = parseNdjson<{ kind: string; code?: string }>(dedupRes.stdout);
    expect(dedupItems.filter((x) => x.kind === "diagnostic")).toHaveLength(1);
    expect(dedupItems.at(-1)).toEqual({ kind: "summary", passed: 0, failed: 0 });
  });
});

describe("triad CLI (Stage 1C: query & variance explain)", () => {
  test("triad query emits text and NDJSON symbols on good.ts, diagnostics+symbols with exit 1 on bad.ts, multi-file headers, and dedups multi-file config diagnostics", async () => {
    const goodText = await runCli(["query", GOOD_FILE]);
    expect(goodText.code).toBe(0);
    expect(goodText.stderr).toBe("");
    expect(goodText.stdout).not.toContain(`== ${GOOD_FILE} ==`);
    expect(goodText.stdout).toContain("export interface AppLog: AppLog [capabilities=AppLog");
    expect(goodText.stdout).toContain("export function sumSlice:");
    expect(goodText.stdout).toContain("[rt deterministic=true]");
    expect(goodText.stdout).toContain("export function dotWithScratch:");
    expect(goodText.stdout).toContain("[strict deterministic=false capabilities=Alloc]");
    expect(goodText.stdout).toContain("[managed capabilities=Alloc,AppLog]");
    expect(goodText.stdout).not.toContain("[managed deterministic=");

    const goodJson = await runCli(["query", "--json", GOOD_FILE]);
    expect(goodJson.code).toBe(0);
    expect(goodJson.stderr).toBe("");
    const syms = parseNdjson(goodJson.stdout);
    expect(syms.every((s) => s.kind === "symbol" && s.file === GOOD_FILE)).toBe(true);
    const formatTagSym = syms.find((s) => s.name === "formatTag");
    expect(formatTagSym).toMatchObject({
      symbolKind: "function",
      layer: "managed",
      capabilities: [],
      exported: true,
    });
    expect(formatTagSym?.deterministic).toBeUndefined();
    const runWorkflowSym = syms.find((s) => s.name === "runWorkflow");
    expect(runWorkflowSym).toMatchObject({
      symbolKind: "function",
      layer: "managed",
      capabilities: ["Alloc", "AppLog"],
      exported: true,
    });
    expect(runWorkflowSym?.deterministic).toBeUndefined();
    expect(syms.find((s) => s.name === "sumSlice")).toMatchObject({
      symbolKind: "function",
      layer: "rt",
      deterministic: true,
      capabilities: [],
    });
    expect(syms.find((s) => s.name === "dotWithScratch")).toMatchObject({
      symbolKind: "function",
      layer: "strict",
      deterministic: false,
      capabilities: ["Alloc"],
    });

    // File with compile errors -> exit 1, outputs diagnostics AND symbols
    const badJson = await runCli(["query", "--json", BAD_FILE]);
    expect(badJson.code).toBe(1);
    expect(badJson.stderr).toBe("");
    const badItems = parseNdjson(badJson.stdout);
    expect(badItems.some((x) => x.kind === "diagnostic" && x.code === "E5001")).toBe(true);
    expect(badItems.some((x) => x.kind === "symbol" && x.name === "badRtCap")).toBe(true);

    // Multi-file query with shared broken tsconfig.json deduplicates E7003 and prints file separator headers in text mode
    const dir = makeTempDir("triad-cli-query-dedup-");
    writeFileSync(
      join(dir, "tsconfig.json"),
      JSON.stringify({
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
        },
        include: ["./*.ts"],
      }),
    );
    const a = join(dir, "a.ts");
    const b = join(dir, "b.ts");
    writeFileSync(a, "export const alpha = 1;\n");
    writeFileSync(b, "export const beta = 2;\n");
    const multiRes = await runCli(["query", "--json", a, b]);
    expect(multiRes.code).toBe(1);
    const multiItems = parseNdjson(multiRes.stdout);
    expect(multiItems.filter((x) => x.kind === "diagnostic" && x.code === "E7003")).toHaveLength(1);
    expect(multiItems.filter((x) => x.kind === "symbol").map((x) => x.name)).toEqual(["alpha", "beta"]);

    const multiText = await runCli(["query", a, b]);
    expect(multiText.code).toBe(1);
    expect(multiText.stdout).toContain(`== ${a} ==\n`);
    expect(multiText.stdout).toContain(`\n== ${b} ==\n`);
    expect(multiText.stdout).toContain("export const alpha: 1");
    expect(multiText.stdout).toContain("export const beta: 2");
  });

  test("triad query rejects invalid flags, non-.ts files, missing files, and runs cleanly as subprocess", async () => {
    const dir = makeTempDir("triad-cli-query-err-");
    const ok = join(dir, "ok.ts");
    writeFileSync(ok, "export function f(x: number): number { return x + 1; }\n");

    expect((await runCli(["query"])).code).toBe(2);
    expect((await runCli(["query", "--fix", ok])).code).toBe(2);
    expect((await runCli(["query", "--all", ok])).code).toBe(2);
    expect((await runCli(["query", "--filter=f", ok])).code).toBe(2);
    expect((await runCli(["query", join(dir, "missing.ts")])).code).toBe(2);

    for (const name of ["a.js", "b.mts", "c.d.ts", "d.c.d.ts", "e.txt"]) {
      const p = join(dir, name);
      writeFileSync(p, "export const x = 1;\n");
      const res = await runCli(["query", "--json", p]);
      expect(res.code).toBe(2);
      const errObj = JSON.parse(res.stderr.trim()) as { kind: string; code: string };
      expect(errObj.kind).toBe("error");
      expect(errObj.code).toBe("CLI_ERROR");
    }

    // Explain E2002 (unawaited-promise), E2005 (variance), E2006 (ensures), E5002 (top-level-capability)
    const exp2002 = await runCli(["explain", "--json", "E2002"]);
    expect(exp2002.code).toBe(0);
    const exp2002Obj = JSON.parse(exp2002.stdout.trim()) as {
      code: string;
      title: string;
      kinds?: Record<string, string>;
    };
    expect(exp2002Obj.code).toBe("E2002");
    expect(exp2002Obj.title).toContain("Promise");
    expect(exp2002Obj.kinds).toBeUndefined();

    const exp2005 = await runCli(["explain", "--json", "E2005"]);
    expect(exp2005.code).toBe(0);
    const exp2005Obj = JSON.parse(exp2005.stdout.trim()) as { kinds?: Record<string, string> };
    expect(exp2005Obj.kinds?.["mutable-array-covariance"]).toBeDefined();
    expect(exp2005Obj.kinds?.["mutable-tuple-covariance"]).toBeDefined();

    const exp2006 = await runCli(["explain", "--json", "E2006"]);
    expect(exp2006.code).toBe(0);
    const exp2006Obj = JSON.parse(exp2006.stdout.trim()) as {
      code: string;
      title: string;
      kinds?: Record<string, string>;
    };
    expect(exp2006Obj.code).toBe("E2006");
    expect(exp2006Obj.title).toContain("ensures");
    expect(exp2006Obj.kinds).toBeUndefined();

    const exp5002 = await runCli(["explain", "--json", "E5002"]);
    expect(exp5002.code).toBe(0);
    const exp5002Obj = JSON.parse(exp5002.stdout.trim()) as { kinds?: Record<string, string> };
    expect(exp5002Obj.kinds?.["top-level-capability"]).toBeDefined();

    // Real subprocess runs with zero stderr noise
    const sub = spawnSync(process.execPath, [CLI_PATH, "query", ok], {
      cwd: ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    expect(sub.status).toBe(0);
    expect(sub.stderr).toBe("");
    expect(sub.stdout).toContain("export function f: (x: number) => number [managed]");
    expect(sub.stdout).not.toContain("deterministic=");
  });

  test("cli.ts lazy subcommand imports avoid loading ts-host/tsgo/esbuild/prover/mutator on --help, usage errors, and explain", async () => {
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
const args = JSON.parse(process.argv[3]);
let stdout = "";
let stderr = "";
const code = await cli.main(args, (s) => { stdout += s; }, (s) => { stderr += s; });
process.stdout.write(JSON.stringify({ code, stdout, stderr, loaded: [...loaded] }));
`;
    const runProbe = (args: readonly string[]) => {
      const res = spawnSync(
        process.execPath,
        ["--input-type=module", "-e", probeScript, "probe", CLI_PATH, JSON.stringify(args)],
        { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
      );
      expect(res.status, res.stderr).toBe(0);
      return JSON.parse(res.stdout) as {
        code: number;
        stdout: string;
        stderr: string;
        loaded: string[];
      };
    };

    const heavyPattern =
      /(?:ts-host|overlay|prove|mutate|smt|build-browser|build-node|test-runner|query|mcp|native|wasm-build)\.ts$|esbuild|z3-solver|typescript\/unstable/;

    const helpRes = runProbe(["--help"]);
    expect(helpRes.code).toBe(0);
    expect(helpRes.stdout).toContain("usage: triad");
    expect(helpRes.stdout).toContain("[--version|-V]");
    expect(helpRes.loaded.filter((u) => heavyPattern.test(u))).toEqual([]);
    expect(helpRes.loaded.some((u) => u.endsWith("/explain.ts"))).toBe(false);

    const verRes = runProbe(["--version"]);
    const expectedVersion = (
      JSON.parse(readFileSync(join(ROOT, "packages/compiler/package.json"), "utf8")) as {
        version: string;
      }
    ).version;
    expect(verRes.code).toBe(0);
    expect(verRes.stdout.trim()).toBe(expectedVersion);
    expect(verRes.loaded.filter((u) => heavyPattern.test(u))).toEqual([]);
    expect(verRes.loaded.some((u) => u.endsWith("/explain.ts"))).toBe(false);

    const verShort = await runCli(["-V"]);
    expect(verShort.code).toBe(0);
    expect(verShort.stdout.trim()).toBe(expectedVersion);

    const verJson = await runCli(["--version", "--json"]);
    expect(verJson.code).toBe(0);
    expect(parseNdjson(verJson.stdout)).toEqual([{ kind: "version", version: expectedVersion }]);

    const errRes = runProbe(["no-such-cmd"]);
    expect(errRes.code).toBe(2);
    expect(errRes.loaded.filter((u) => heavyPattern.test(u))).toEqual([]);
    expect(errRes.loaded.some((u) => u.endsWith("/explain.ts"))).toBe(false);

    const expRes = runProbe(["explain", "E2014"]);
    expect(expRes.code).toBe(0);
    expect(expRes.stdout).toContain("--target=node");
    expect(expRes.stdout).toContain("--target=browser");
    expect(expRes.loaded.some((u) => u.endsWith("/explain.ts"))).toBe(true);
    expect(expRes.loaded.filter((u) => heavyPattern.test(u))).toEqual([]);

    const exp3004 = await runCli(["explain", "E3004"]);
    expect(exp3004.code).toBe(0);
    expect(exp3004.stdout).toContain("ptr.slice");
    expect(exp3004.stdout).toContain("ptr.borrow");
  });

  test("B10 multi-target shared-graph execution produces identical results for test and mutate (default, --all, --backend=both)", async () => {
    const dir = makeTempDir("triad-cli-b10-multi-");
    const shared = join(dir, "shared.ts");
    const a = join(dir, "a.ts");
    const b = join(dir, "b.ts");

    writeFileSync(
      shared,
      `import { i32, test, type Test, type i32 as I32 } from "@kw4r3n/triad-core";

export function scale(x: I32): I32 {
  "use rt";
  return x * i32(2);
}

export function bump(n: number): number {
  return n + 1;
}

test("shared rt+managed", (t: Test) => {
  t.eq(scale(i32(4)), i32(8));
  t.eq(bump(3), 4);
});
`,
      "utf8",
    );
    writeFileSync(
      a,
      `import { i32, test, type Test, type i32 as I32 } from "@kw4r3n/triad-core";
import { scale, bump } from "./shared.ts";

export function calcA(x: I32): I32 {
  "use rt";
  return scale(x) + i32(1);
}

export function managedA(x: number): number {
  return bump(x) + 10;
}

test("entry a", (t: Test) => {
  t.eq(calcA(i32(3)), i32(7));
  t.eq(managedA(2), 13);
});
`,
      "utf8",
    );
    writeFileSync(
      b,
      `import { i32, test, type Test, type i32 as I32 } from "@kw4r3n/triad-core";
import { scale, bump } from "./shared.ts";

export function calcB(x: I32): I32 {
  "use rt";
  return scale(x) + i32(5);
}

export function managedB(x: number): number {
  return bump(x) + 20;
}

test("entry b", (t: Test) => {
  t.eq(calcB(i32(3)), i32(11));
  t.eq(managedB(2), 23);
});
`,
      "utf8",
    );

    // 1. `triad test --backend=both` without --all: multi-target matches concatenated single-target runs
    const singleA = await runCli(["test", "--backend=both", "--json", a]);
    const singleB = await runCli(["test", "--backend=both", "--json", b]);
    const multiBoth = await runCli(["test", "--backend=both", "--json", a, b]);
    expect(singleA.code).toBe(0);
    expect(singleB.code).toBe(0);
    expect(multiBoth.code).toBe(0);
    expect(multiBoth.stderr).toBe("");
    const testItemsSingle = [
      ...parseNdjson(singleA.stdout).filter((x) => x.kind === "test"),
      ...parseNdjson(singleB.stdout).filter((x) => x.kind === "test"),
    ];
    const multiBothLines = parseNdjson(multiBoth.stdout);
    expect(multiBothLines.filter((x) => x.kind === "test")).toEqual(testItemsSingle);
    expect(multiBothLines.at(-1)).toEqual({ kind: "summary", passed: 2, failed: 0 });

    // 2. `triad test --backend=both --all`: shared test runs once before entry a, entry b runs once
    const multiAll = await runCli(["test", "--backend=both", "--all", "--json", a, b]);
    expect(multiAll.code).toBe(0);
    expect(parseNdjson(multiAll.stdout)).toEqual([
      { kind: "test", file: shared, name: "shared rt+managed", ok: true },
      { kind: "test", file: a, name: "entry a", ok: true },
      { kind: "test", file: b, name: "entry b", ok: true },
      { kind: "summary", passed: 3, failed: 0 },
    ]);

    // 3. `triad mutate --no-cache` without --all: multi-target matches single-target runs
    const mutSingleA = await runCli(["mutate", "--no-cache", "--json", a]);
    const mutSingleB = await runCli(["mutate", "--no-cache", "--json", b]);
    const mutMulti = await runCli(["mutate", "--no-cache", "--json", a, b]);
    expect(mutSingleA.code).toBe(0);
    expect(mutSingleB.code).toBe(0);
    expect(mutMulti.code).toBe(0);
    const normMutant = (m: Record<string, unknown>) => ({
      file: m.file,
      fn: m.fn,
      layer: m.layer,
      op: m.op,
      range: m.range,
      status: m.status,
      killedBy: m.killedBy,
    });
    const expectedMutants = [
      ...parseNdjson(mutSingleA.stdout)
        .filter((x) => x.kind === "mutant")
        .map(normMutant),
      ...parseNdjson(mutSingleB.stdout)
        .filter((x) => x.kind === "mutant")
        .map(normMutant),
    ];
    const actualMutMulti = parseNdjson(mutMulti.stdout);
    expect(actualMutMulti.filter((x) => x.kind === "mutant").map(normMutant)).toEqual(expectedMutants);
    const sumA = parseNdjson(mutSingleA.stdout).at(-1)!;
    const sumB = parseNdjson(mutSingleB.stdout).at(-1)!;
    expect(actualMutMulti.at(-1)).toMatchObject({
      kind: "mutate-summary",
      total: Number(sumA.total) + Number(sumB.total),
      killed: Number(sumA.killed) + Number(sumB.killed),
      survived: Number(sumA.survived) + Number(sumB.survived),
    });

    // 4. `triad mutate --all --no-cache`: shared functions are mutated exactly once
    const mutMultiAll = await runCli(["mutate", "--all", "--no-cache", "--json", a, b]);
    expect(mutMultiAll.code).toBe(0);
    const allMutLines = parseNdjson(mutMultiAll.stdout).filter((x) => x.kind === "mutant");
    const singleAllA = parseNdjson((await runCli(["mutate", "--all", "--no-cache", "--json", a])).stdout).filter(
      (x) => x.kind === "mutant",
    );
    const singleOnlyB = parseNdjson(mutSingleB.stdout).filter((x) => x.kind === "mutant");
    expect(allMutLines.filter((m) => m.fn === "scale").length).toBe(
      singleAllA.filter((m) => m.fn === "scale").length,
    );
    expect(allMutLines.filter((m) => m.fn === "bump").length).toBe(
      singleAllA.filter((m) => m.fn === "bump").length,
    );
    expect(allMutLines.length).toBe(singleAllA.length + singleOnlyB.length);
  }, 30_000);

  test("triad init scaffolds tsconfig, main.ts, package.json, .npmrc, respects existing files, and supports --mcp/--force/--json", async () => {
    const dir = makeTempDir("triad-cli-init-");
    const targetDir = join(dir, "My App");

    // 1. Fresh initialization without --mcp
    const first = await runCli(["init", targetDir]);
    expect(first.code).toBe(0);
    expect(first.stderr).toBe("");
    expect(first.stdout).toContain("create tsconfig.json");
    expect(first.stdout).toContain("create main.ts");
    expect(first.stdout).toContain("create package.json");
    expect(first.stdout).toContain("create .npmrc");
    expect(existsSync(join(targetDir, ".mcp.json"))).toBe(false);

    const pkgJson = JSON.parse(readFileSync(join(targetDir, "package.json"), "utf8")) as {
      name: string;
      dependencies: Record<string, string>;
      devDependencies: Record<string, string>;
    };
    expect(pkgJson.name).toBe("my-app");
    expect(pkgJson.dependencies["@kw4r3n/triad-core"]).toMatch(/^\^/);
    expect(pkgJson.dependencies["@kw4r3n/triad-std"]).toMatch(/^\^/);
    expect(pkgJson.devDependencies["@kw4r3n/triad-compiler"]).toMatch(/^\^/);
    expect(readFileSync(join(targetDir, ".npmrc"), "utf8")).toContain(
      "@kw4r3n:registry=https://npm.pkg.github.com",
    );
    const tsconfig = JSON.parse(readFileSync(join(targetDir, "tsconfig.json"), "utf8")) as {
      extends: string;
      include: string[];
      exclude: string[];
    };
    expect(tsconfig.extends).toBe("@kw4r3n/triad-core/tsconfig.json");
    expect(tsconfig.include).toEqual(["./**/*.ts", "./**/*.c.d.ts"]);
    expect(tsconfig.exclude).toEqual(["node_modules", "dist", "dist-*", ".triad-cache"]);

    // 2. Existing files are preserved unless --force is passed
    writeFileSync(join(targetDir, "main.ts"), "// custom\n", "utf8");
    const secondText = await runCli(["init", targetDir]);
    expect(secondText.code).toBe(0);
    expect(secondText.stdout).toContain("skip   package.json (exists)");
    expect(secondText.stdout).toContain("existing package.json preserved");

    const second = await runCli(["init", "--json", "--mcp", targetDir]);
    expect(second.code).toBe(0);
    expect(parseNdjson(second.stdout)).toEqual([
      {
        kind: "init",
        dir: targetDir,
        created: [".mcp.json"],
        skipped: ["tsconfig.json", "main.ts", "package.json", ".npmrc"],
      },
    ]);
    expect(readFileSync(join(targetDir, "main.ts"), "utf8")).toBe("// custom\n");
    expect(existsSync(join(targetDir, ".mcp.json"))).toBe(true);

    // 3. --force overwrites existing files
    const forced = await runCli(["init", "--force", "--mcp", "--json", targetDir]);
    expect(forced.code).toBe(0);
    expect(parseNdjson(forced.stdout)).toEqual([
      {
        kind: "init",
        dir: targetDir,
        created: ["tsconfig.json", "main.ts", "package.json", ".npmrc", ".mcp.json"],
        skipped: [],
      },
    ]);
    expect(readFileSync(join(targetDir, "main.ts"), "utf8")).toContain("export function main(host: HostCaps)");

    // 4. Rejects unexpected flags and positional counts
    const badFlag = await runCli(["init", "--fix", targetDir]);
    expect(badFlag.code).toBe(2);
    const badCheckFlag = await runCli(["check", "--mcp", join(targetDir, "main.ts")]);
    expect(badCheckFlag.code).toBe(2);
  });

  test("detectPackageManager resolves packageManager > lockfile > npm_config_user_agent > npm default", () => {
    const base = makeTempDir("triad-pm-detect-");

    // 1. Default fallback in empty dir with empty env
    const emptyDir = join(base, "empty");
    mkdirSync(emptyDir, { recursive: true });
    expect(detectPackageManager(emptyDir, {})).toBe("npm");

    // 2. npm_config_user_agent detection
    expect(detectPackageManager(emptyDir, { npm_config_user_agent: "npm/11.0.0 node/v24.0.0" })).toBe("npm");
    expect(detectPackageManager(emptyDir, { npm_config_user_agent: "pnpm/12.21.0 npm/? node/v24.0.0" })).toBe("pnpm");
    expect(detectPackageManager(emptyDir, { npm_config_user_agent: "yarn/4.5.0 npm/? node/v24.0.0" })).toBe("yarn");
    expect(detectPackageManager(emptyDir, { npm_config_user_agent: "bun/1.4.5 npm/? node/v24.0.0" })).toBe("bun");

    // 3. Lockfiles take precedence over npm_config_user_agent
    const lockCases: ReadonlyArray<readonly [string, string, "npm" | "pnpm" | "yarn" | "bun"]> = [
      ["pnpm", "pnpm-lock.yaml", "pnpm"],
      ["yarn", "yarn.lock", "yarn"],
      ["bun", "bun.lock", "bun"],
      ["bunb", "bun.lockb", "bun"],
      ["npm", "package-lock.json", "npm"],
      ["shrinkwrap", "npm-shrinkwrap.json", "npm"],
    ];
    for (const [name, lockFile, expected] of lockCases) {
      const dir = join(base, `lock-${name}`);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, lockFile), "", "utf8");
      const conflictingUa = expected === "pnpm" ? "npm/11.0.0" : "pnpm/12.0.0";
      expect(detectPackageManager(dir, { npm_config_user_agent: conflictingUa })).toBe(expected);
    }

    // 4. package.json#packageManager takes precedence over lockfiles and user agent
    const pkgMgrDir = join(base, "pkg-mgr");
    mkdirSync(pkgMgrDir, { recursive: true });
    writeFileSync(join(pkgMgrDir, "pnpm-lock.yaml"), "", "utf8");
    writeFileSync(join(pkgMgrDir, "package.json"), JSON.stringify({ packageManager: "yarn@4.5.0" }), "utf8");
    expect(detectPackageManager(pkgMgrDir, { npm_config_user_agent: "bun/1.4.5" })).toBe("yarn");
  });

  test("triad init --mcp emits package-manager-specific .mcp.json and next-step commands", () => {
    const base = makeTempDir("triad-cli-init-pm-");
    const cleanEnv: NodeJS.ProcessEnv = { ...process.env };
    for (const k of Object.keys(cleanEnv)) {
      if (k.toLowerCase() === "npm_config_user_agent") delete cleanEnv[k];
    }

    const runInitClean = (dir: string) => {
      const res = spawnSync(process.execPath, [CLI_PATH, "init", "--mcp", dir], {
        encoding: "utf8",
        env: cleanEnv,
      });
      return res;
    };

    // Default (no lockfile, no user agent) -> npm + npx --no --
    const npmDir = join(base, "npm-proj");
    mkdirSync(npmDir, { recursive: true });
    const npmRes = runInitClean(npmDir);
    expect(npmRes.status).toBe(0);
    expect(npmRes.stdout).toContain("next: npm install && npm run check && npm run test");
    expect(JSON.parse(readFileSync(join(npmDir, ".mcp.json"), "utf8"))).toEqual({
      mcpServers: { triad: { command: "npx", args: ["--no", "--", "triad", "mcp"] } },
    });

    // pnpm-lock.yaml -> pnpm exec
    const pnpmDir = join(base, "pnpm-proj");
    mkdirSync(pnpmDir, { recursive: true });
    writeFileSync(join(pnpmDir, "pnpm-lock.yaml"), "", "utf8");
    const pnpmRes = runInitClean(pnpmDir);
    expect(pnpmRes.status).toBe(0);
    expect(pnpmRes.stdout).toContain("next: pnpm install && pnpm run check && pnpm run test");
    expect(JSON.parse(readFileSync(join(pnpmDir, ".mcp.json"), "utf8"))).toEqual({
      mcpServers: { triad: { command: "pnpm", args: ["exec", "triad", "mcp"] } },
    });

    // bun.lock -> bun x
    const bunDir = join(base, "bun-proj");
    mkdirSync(bunDir, { recursive: true });
    writeFileSync(join(bunDir, "bun.lock"), "", "utf8");
    const bunRes = runInitClean(bunDir);
    expect(bunRes.status).toBe(0);
    expect(bunRes.stdout).toContain("next: bun install && bun run check && bun run test");
    expect(JSON.parse(readFileSync(join(bunDir, ".mcp.json"), "utf8"))).toEqual({
      mcpServers: { triad: { command: "bun", args: ["x", "triad", "mcp"] } },
    });

    // yarn.lock -> npx --no -- + yarn next-step
    const yarnDir = join(base, "yarn-proj");
    mkdirSync(yarnDir, { recursive: true });
    writeFileSync(join(yarnDir, "yarn.lock"), "", "utf8");
    const yarnRes = runInitClean(yarnDir);
    expect(yarnRes.status).toBe(0);
    expect(yarnRes.stdout).toContain("next: yarn install && yarn run check && yarn run test");
    expect(JSON.parse(readFileSync(join(yarnDir, ".mcp.json"), "utf8"))).toEqual({
      mcpServers: { triad: { command: "npx", args: ["--no", "--", "triad", "mcp"] } },
    });
  });

  test("Step 4: triad preview serves static files with COOP/COEP headers, blocks path traversal/symlink escape, and handles CLI lifecycle", async () => {
    const dir = makeTempDir("triad-cli-preview-");
    const outsideDir = join(dir, "outside");
    const siteDir = join(dir, "dist-web");
    mkdirSync(outsideDir, { recursive: true });
    mkdirSync(siteDir, { recursive: true });
    const secretPath = join(outsideDir, "secret.txt");
    writeFileSync(secretPath, "TOP_SECRET_DATA", "utf8");
    writeFileSync(join(siteDir, "index.html"), "<!doctype html><html><body>preview ok</body></html>\n", "utf8");
    writeFileSync(join(siteDir, "app.js"), "console.log('hi');\n", "utf8");
    writeFileSync(join(siteDir, "module.wasm"), Buffer.from([0x00, 0x61, 0x73, 0x6d]));
    if (process.platform !== "win32") {
      symlinkSync(secretPath, join(siteDir, "escape.txt"));
    }

    const srv = await startPreviewServer({ dir: siteDir, port: 0 });
    try {
      const resRoot = await fetch(srv.url);
      expect(resRoot.status).toBe(200);
      expect(resRoot.headers.get("cross-origin-opener-policy")).toBe("same-origin");
      expect(resRoot.headers.get("cross-origin-embedder-policy")).toBe("require-corp");
      expect(resRoot.headers.get("cross-origin-resource-policy")).toBe("same-origin");
      expect(resRoot.headers.get("content-type")).toContain("text/html");
      expect(await resRoot.text()).toContain("preview ok");

      const resWasm = await fetch(`${srv.url}module.wasm`);
      expect(resWasm.status).toBe(200);
      expect(resWasm.headers.get("content-type")).toBe("application/wasm");
      expect(resWasm.headers.get("cross-origin-embedder-policy")).toBe("require-corp");

      const resHead = await fetch(`${srv.url}app.js`, { method: "HEAD" });
      expect(resHead.status).toBe(200);
      expect(resHead.headers.get("content-type")).toContain("application/javascript");
      expect(await resHead.text()).toBe("");

      const resPost = await fetch(srv.url, { method: "POST" });
      expect(resPost.status).toBe(405);

      for (const badPath of ["../outside/secret.txt", "%2e%2e/outside/secret.txt"]) {
        const resTrav = await fetch(`${srv.url}${badPath}`);
        expect([403, 404]).toContain(resTrav.status);
        expect(await resTrav.text()).not.toContain("TOP_SECRET_DATA");
      }
      if (process.platform !== "win32") {
        const resSym = await fetch(`${srv.url}escape.txt`);
        expect(resSym.status).toBe(403);
        expect(await resSym.text()).not.toContain("TOP_SECRET_DATA");
      }

      const resMissing = await fetch(`${srv.url}missing.js`);
      expect(resMissing.status).toBe(404);
    } finally {
      await srv.close();
    }

    // CLI subprocess: `triad preview --port=0 --json <dir>` emits JSON url, serves COOP/COEP, and exits cleanly on SIGTERM
    const child = spawn(process.execPath, [CLI_PATH, "preview", "--port=0", "--json", siteDir], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    const meta = await new Promise<{ kind: string; url: string; port: number }>((resolveMeta, rejectMeta) => {
      let stdoutBuf = "";
      let stderrBuf = "";
      const timer = setTimeout(() => {
        child.kill();
        rejectMeta(new Error(`triad preview timed out; stdout=${stdoutBuf} stderr=${stderrBuf}`));
      }, 15_000);
      child.stderr.on("data", (chunk: Buffer) => {
        stderrBuf += chunk.toString("utf8");
      });
      child.stdout.on("data", (chunk: Buffer) => {
        stdoutBuf += chunk.toString("utf8");
        const nl = stdoutBuf.indexOf("\n");
        if (nl >= 0) {
          clearTimeout(timer);
          resolveMeta(JSON.parse(stdoutBuf.slice(0, nl)) as { kind: string; url: string; port: number });
        }
      });
      child.on("error", (err) => {
        clearTimeout(timer);
        rejectMeta(err);
      });
    });
    expect(meta.kind).toBe("preview");
    expect(meta.port).toBeGreaterThan(0);
    const subRes = await fetch(meta.url);
    expect(subRes.status).toBe(200);
    expect(subRes.headers.get("cross-origin-opener-policy")).toBe("same-origin");
    expect(subRes.headers.get("cross-origin-embedder-policy")).toBe("require-corp");

    const exitPromise = new Promise<{ code: number | null; signal: string | null }>((resExit) => {
      child.once("exit", (code, signal) => resExit({ code, signal }));
    });
    child.kill("SIGTERM");
    const exitInfo = await exitPromise;
    if (process.platform !== "win32") {
      expect(exitInfo.code).toBe(0);
    }

    // Usage & validation errors -> exit 2
    expect((await runCli(["preview", join(dir, "missing-dir")])).code).toBe(2);
    expect((await runCli(["preview", join(siteDir, "index.html")])).code).toBe(2);
    expect((await runCli(["preview", "--port=abc", siteDir])).code).toBe(2);
    expect((await runCli(["preview", "--port=70000", siteDir])).code).toBe(2);
    expect((await runCli(["preview", "--fix", siteDir])).code).toBe(2);
    expect((await runCli(["check", "--port=4173", GOOD_FILE])).code).toBe(2);
  }, 30_000);

  test("computeRunCacheKey invalidates when compilerVersion changes", async () => {
    const dir = makeTempDir("triad-run-cache-ver-");
    const entry = join(dir, "app.ts");
    writeFileSync(
      entry,
      `import type { HostCaps } from "@kw4r3n/triad-core";\nexport function main(_host: HostCaps): number { return 0; }\n`,
      "utf8",
    );
    const k1a = await computeRunCacheKey({
      absEntry: entry,
      target: "node",
      backend: "c",
      release: false,
      strict: false,
      compilerVersion: "0.20261204.1",
    });
    const k1b = await computeRunCacheKey({
      absEntry: entry,
      target: "node",
      backend: "c",
      release: false,
      strict: false,
      compilerVersion: "0.20261204.1",
    });
    const k2 = await computeRunCacheKey({
      absEntry: entry,
      target: "node",
      backend: "c",
      release: false,
      strict: false,
      compilerVersion: "0.20261207.0",
    });
    expect(k1a).toBe(k1b);
    expect(k1a).not.toBe(k2);
  });

  test("human diagnostic formatting shows snippet, caret, relative path, and explain hint while --json stays NDJSON", async () => {
    const dir = makeTempDir("triad-human-diag-");
    const subDir = join(dir, "src");
    mkdirSync(subDir, { recursive: true });
    const badFile = join(subDir, "bad.ts");
    writeFileSync(badFile, `export function f(x: number): number {\n  var y = x;\n  return y;\n}\n`, "utf8");

    const humanRes = await runCli(["check", badFile]);
    expect(humanRes.code).toBe(1);
    expect(humanRes.stdout).toContain("error E1001:");
    expect(humanRes.stdout).toContain("2 |   var y = x;");
    expect(humanRes.stdout).toContain("|   ^^^");
    expect(humanRes.stdout).toContain("hint: run 'triad explain E1001' for details");

    const relFormatted = formatHumanDiagnostics(
      [
        {
          code: "E1001",
          severity: "error",
          file: badFile,
          range: { start: { line: 2, col: 3 }, end: { line: 2, col: 6 } },
          message: "'var' declarations are disallowed",
        },
      ],
      dir,
      (code) => code === "E1001",
    );
    expect(relFormatted).toContain(`${join("src", "bad.ts")}:2:3: error E1001:`);
    expect(relFormatted).toContain("2 |   var y = x;");
    expect(relFormatted).toContain("  |   ^^^");
    expect(relFormatted).toContain("hint: run 'triad explain E1001' for details");

    const jsonRes = await runCli(["check", "--json", badFile]);
    expect(jsonRes.code).toBe(1);
    const items = parseNdjson<{ kind: string; code: string }>(jsonRes.stdout);
    expect(items.length).toBeGreaterThan(0);
    expect(items.every((i) => i.kind === "diagnostic")).toBe(true);
  });

  test("directory target expansion works for check and ignores .d.ts/node_modules while build rejects directories", async () => {
    const dir = makeTempDir("triad-dir-targets-");
    const sub = join(dir, "src");
    const nm = join(dir, "node_modules", "ignored");
    const emptyDir = join(dir, "empty");
    mkdirSync(sub, { recursive: true });
    mkdirSync(nm, { recursive: true });
    mkdirSync(emptyDir, { recursive: true });

    writeStrictConfig(dir);
    writeFileSync(join(sub, "ok.ts"), `export function ok(x: number): number { return x + 1; }\n`, "utf8");
    writeFileSync(join(sub, "types.d.ts"), `export declare const validDts: number;\n`, "utf8");
    writeFileSync(join(nm, "bad.ts"), `export var ignoredVar = 1;\n`, "utf8");

    const okDir = await runCli(["check", dir]);
    expect(okDir).toEqual({ code: 0, stdout: "", stderr: "" });

    writeFileSync(join(sub, "bad.ts"), `export function bad(): number { var x = 1; return x; }\n`, "utf8");
    const badDir = await runCli(["check", dir]);
    expect(badDir.code).toBe(1);
    expect(badDir.stdout).toContain("E1001");

    const emptyRes = await runCli(["check", emptyDir]);
    expect(emptyRes.code).toBe(2);
    expect(emptyRes.stderr).toContain("no '.ts' files found in directory");

    const buildDirRes = await runCli(["build", "--target=node", dir]);
    expect(buildDirRes.code).toBe(2);
    expect(buildDirRes.stderr).toContain("not a file:");
  });

  test("mutate --exclude supports repeatable flags, skips excluded files, and rejects non-mutate commands or empty paths with exit 2", async () => {
    const dir = makeTempDir("triad-cli-exclude-");
    const modA = join(dir, "a.ts");
    const modB = join(dir, "b.ts");
    const modC = join(dir, "c.ts");
    const testEntry = join(dir, "main.test.ts");

    writeFileSync(modA, `export function fnA(x: number): number { return x + 1; }\n`, "utf8");
    writeFileSync(modB, `export function fnB(x: number): number { return x + 2; }\n`, "utf8");
    writeFileSync(modC, `export function fnC(x: number): number { return x + 3; }\n`, "utf8");
    writeFileSync(
      testEntry,
      `import { test, type Test } from "@kw4r3n/triad-core";
import { fnA } from "./a.ts";
import { fnB } from "./b.ts";
import { fnC } from "./c.ts";

test("all", (t: Test) => {
  t.eq(fnA(1), 2);
  t.eq(fnB(1), 3);
  t.eq(fnC(1), 4);
});
`,
      "utf8",
    );

    const mutRes = await runCli([
      "mutate",
      "--all",
      "--no-cache",
      "--json",
      `--exclude=${modA}`,
      "--exclude",
      modB,
      testEntry,
    ]);
    expect(mutRes.code).toBe(0);
    const mutants = parseNdjson<{ kind: string; fn?: string }>(mutRes.stdout).filter(
      (i) => i.kind === "mutant",
    );
    expect(mutants.some((m) => m.fn === "fnA")).toBe(false);
    expect(mutants.some((m) => m.fn === "fnB")).toBe(false);
    expect(mutants.some((m) => m.fn === "fnC")).toBe(true);

    const checkExcl = await runCli(["check", "--exclude=a.ts", modA]);
    expect(checkExcl.code).toBe(2);
    expect(checkExcl.stderr).toContain("--exclude is only supported for mutate");

    const emptyExcl = await runCli(["mutate", "--exclude=", testEntry]);
    expect(emptyExcl.code).toBe(2);
    expect(emptyExcl.stderr).toContain("--exclude requires a non-empty path");
  }, 45_000);
});
