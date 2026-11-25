import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, test } from "vitest";
import { main } from "../src/cli.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const CLI_PATH = join(ROOT, "packages/compiler/src/cli.ts");
const GOOD_FILE = join(ROOT, "spike/sample/good.ts");
const BAD_FILE = join(ROOT, "spike/fixtures/bad.ts");

const tempDirs: string[] = [];

function makeTempDir(prefix = "triad-cli-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function runCli(argv: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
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
    const items = badJson.stdout
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { kind: string; code: string });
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
    const lines = res.stdout
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { kind: string; applied?: number });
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
    const unsafeItems = unsafeRes.stdout
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { kind: string; code?: string; fixes?: unknown[] });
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

  test("CLI subprocess runs cleanly with zero stderr noise", () => {
    const out = execFileSync(process.execPath, [CLI_PATH, "check", GOOD_FILE], {
      cwd: ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    expect(out).toBe("");
  });
});
