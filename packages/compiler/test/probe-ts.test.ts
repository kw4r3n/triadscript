import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import { checkFiles, createTsSession } from "../src/index.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const FIXTURES_DIR = join(ROOT, "packages/compiler/test/fixtures/probe-ts");

function adaptProbeTs(src: string): string {
  const splitArgs = (s: string): string[] => {
    const out: string[] = [];
    let d = 0;
    let cur = "";
    let q: string | null = null;
    for (let i = 0; i < s.length; i++) {
      const c = s[i]!;
      if (q) {
        cur += c;
        if (c === "\\") cur += s[++i] ?? "";
        else if (c === q) q = null;
        continue;
      }
      if (c === '"' || c === "'" || c === "`") {
        q = c;
        cur += c;
        continue;
      }
      if ("([{".includes(c)) d++;
      if (")]}".includes(c)) d--;
      if (c === "," && d === 0) {
        out.push(cur.trim());
        cur = "";
        continue;
      }
      cur += c;
    }
    if (cur.trim()) out.push(cur.trim());
    return out;
  };

  let out = "";
  let i = 0;
  const key = "console.log(";
  while (true) {
    const j = src.indexOf(key, i);
    if (j < 0) {
      out += src.slice(i);
      break;
    }
    out += src.slice(i, j);
    let k = j + key.length;
    let d = 1;
    let q: string | null = null;
    for (; k < src.length && d > 0; k++) {
      const c = src[k]!;
      if (q) {
        if (c === "\\") k++;
        else if (c === q) q = null;
        continue;
      }
      if (c === '"' || c === "'" || c === "`") {
        q = c;
        continue;
      }
      if (c === "(") d++;
      if (c === ")") d--;
    }
    const args = splitArgs(src.slice(j + key.length, k - 1));
    const body =
      args.length === 1 && /^["`]/.test(args[0]!)
        ? args[0]!
        : "`" +
          args.map((a) => (/^"[^"\\]*"$/.test(a) ? a.slice(1, -1) : "${" + a + "}")).join(" ") +
          "`";
    out += `log.info(${body})`;
    i = k;
  }

  const header = `import { type Capability } from "@triad/core";\ninterface ProbeLog extends Capability {\n  info(msg: string): void;\n}\n`;
  return (
    header +
    out
      .replace(/^function main\(\): void \{/m, "export function main(log: ProbeLog): void {")
      .replace(/^async function main\(\): Promise<void> \{/m, "export async function main(log: ProbeLog): Promise<void> {")
      .replace(/^main\(\);\n?/m, "")
  );
}

describe("probe-ts 31-file regression", () => {
  test("passes exactly 27/31 files and rejects only the 4 intentional soundness violations", () => {
    const dir = mkdtempSync(join(tmpdir(), "triad-probe-ts-"));
    const session = createTsSession(dir);
    try {
      const files = readdirSync(FIXTURES_DIR)
        .filter((f) => f.endsWith(".ts"))
        .sort();
      expect(files.length).toBe(31);

      const adaptedPaths = files.map((file) => {
        const dst = join(dir, file);
        writeFileSync(dst, adaptProbeTs(readFileSync(join(FIXTURES_DIR, file), "utf8")));
        return dst;
      });

      const { results } = checkFiles(adaptedPaths, { session });
      const failures = new Map<string, string[]>();
      let passed = 0;

      for (let idx = 0; idx < files.length; idx++) {
        const name = files[idx]!;
        const diags = results[idx]!.diagnostics;
        if (diags.length === 0) {
          passed++;
        } else {
          failures.set(
            name,
            diags.map((d) => d.code),
          );
        }
      }

      expect(passed).toBe(27);
      expect(Object.fromEntries(failures)).toEqual({
        "p12_trycatch.ts": ["E1007", "E1007", "E1007"],
        "p18_logicalassign.ts": ["E2004", "E2004"],
        "p23_async.ts": ["E1007"],
        "p25_json.ts": ["E5001"],
      });
    } finally {
      session.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
