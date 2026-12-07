import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { checkFiles, runTestFile } from "../src/index.ts";
import { REPO_ROOT, useSharedTsSession } from "./helpers.ts";

const { getSession } = useSharedTsSession("triad-examples-gzlog-");
const GZLOG_DIR = join(REPO_ROOT, "examples", "gzlog");
const GZLOG_FILES = ["main.ts", "core.ts", "parse.ts", "zlib.ts"].map((f) => join(GZLOG_DIR, f));
const GZLOG_TEST_FILES = ["core.ts", "parse.ts", "zlib.ts"].map((f) => join(GZLOG_DIR, f));

describe("examples/gzlog verification", () => {
  // examples/gzlog/zlib.c.d.ts uses LP64 `u64` for zlib `uLong`, which is 4-byte `unsigned long` on Windows LLP64.
  test.skipIf(process.platform === "win32")(
    "triad check and triad test pass on examples/gzlog",
    async () => {
      const session = getSession();
      const checked = checkFiles(GZLOG_FILES, { session });
      expect(checked.diagnostics.filter((d) => d.severity === "error")).toEqual([]);

      let totalPassed = 0;
      for (const file of GZLOG_TEST_FILES) {
        const res = await runTestFile(file, { session });
        expect(res.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
        expect(res.results.every((r) => r.ok)).toBe(true);
        totalPassed += res.results.length;
      }
      expect(totalPassed).toBe(5);
    },
    30_000,
  );
});
