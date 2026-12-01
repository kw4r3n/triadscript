import { execFileSync } from "node:child_process";
import { mkdirSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, test } from "vitest";
import * as detmath from "@kw4r3n/triad-std/detmath";
import {
  BUNDLED_CORE_ENTRY,
  BUNDLED_CORE_INTERNAL_ENTRY,
  BUNDLED_STD_ENTRY,
  BUNDLED_STD_NODE_ENTRY,
  BUNDLED_STD_NODE_TYPES,
  buildProject,
  checkFile as rawCheckFile,
  listBundledTriadTypePaths,
  parseBarePackageSpecifier,
  resolveExternalPackageEntry,
  resolvePackageTypesEntryFile,
  runTestFile,
  tsFileContainsStrictOrRtDirective,
} from "../src/index.ts";
import {
  REPO_ROOT,
  parseNdjson,
  runCli,
  useSharedTsSession,
  writeStrictConfig,
} from "./helpers.ts";

const { getSession, makeTempDir } = useSharedTsSession("triad-5b-detmath-tu-");
const checkFile: typeof rawCheckFile = (file, opts) =>
  rawCheckFile(file, { session: getSession(), ...opts });

describe("Stage 5B-1b: dynamic package resolution & directive scanner", () => {
  test("parseBarePackageSpecifier handles scoped/unscoped subpaths and rejects non-bare specifiers", () => {
    expect(parseBarePackageSpecifier("lodash")).toEqual({ pkgName: "lodash", subPath: "." });
    expect(parseBarePackageSpecifier("lodash/fp/map")).toEqual({
      pkgName: "lodash",
      subPath: "./fp/map",
    });
    expect(parseBarePackageSpecifier("@kw4r3n/triad-std")).toEqual({ pkgName: "@kw4r3n/triad-std", subPath: "." });
    expect(parseBarePackageSpecifier("@kw4r3n/triad-std/detmath")).toEqual({
      pkgName: "@kw4r3n/triad-std",
      subPath: "./detmath",
    });
    expect(parseBarePackageSpecifier("@scope/pkg/a/b")).toEqual({
      pkgName: "@scope/pkg",
      subPath: "./a/b",
    });

    for (const bad of [
      "",
      ".",
      "..",
      "./local.ts",
      "../up.ts",
      "/abs/path.ts",
      "node:fs",
      "c:math:math.h",
      "#internal",
      "@onlyscope",
      "@onlyscope/",
    ]) {
      expect(parseBarePackageSpecifier(bad)).toBeUndefined();
    }
  });

  test("resolvePackageTypesEntryFile prefers exports.types and falls back to .ts runtime entry", () => {
    const dir = makeTempDir("triad-pkg-types-");
    const pkgDir = join(dir, "pkg");
    mkdirSync(join(pkgDir, "src"), { recursive: true });
    mkdirSync(join(pkgDir, "dist"), { recursive: true });
    writeFileSync(join(pkgDir, "src/index.ts"), "export const x = 1;\n");
    writeFileSync(join(pkgDir, "src/node.d.ts"), "export declare const n: number;\n");
    writeFileSync(join(pkgDir, "src/node.ts"), "export const n = 1;\n");
    writeFileSync(join(pkgDir, "src/rt.ts"), '"use rt";\nexport function f(): number { return 1; }\n');
    writeFileSync(join(pkgDir, "dist/jsonly.js"), "export const j = 1;\n");
    writeFileSync(
      join(pkgDir, "package.json"),
      JSON.stringify({
        name: "sample-pkg",
        exports: {
          ".": "./src/index.ts",
          "./node": { default: "./src/node.ts", types: "./src/node.d.ts" },
          "./rt": { import: "./src/rt.ts" },
          "./jsonly": { import: "./dist/jsonly.js" },
        },
      }),
    );

    expect(resolvePackageTypesEntryFile(pkgDir, ".")).toBe(join(pkgDir, "src/index.ts"));
    expect(resolvePackageTypesEntryFile(pkgDir, "./node")).toBe(join(pkgDir, "src/node.d.ts"));
    expect(resolvePackageTypesEntryFile(pkgDir, "./rt")).toBe(join(pkgDir, "src/rt.ts"));
    expect(resolvePackageTypesEntryFile(pkgDir, "./jsonly")).toBeUndefined();
    expect(resolvePackageTypesEntryFile(pkgDir, "./missing")).toBeUndefined();
  });

  test("listBundledTriadTypePaths and resolveExternalPackageEntry discover subpaths dynamically and respect node_modules", () => {
    const soloDir = makeTempDir("triad-bundled-paths-");
    const paths = listBundledTriadTypePaths(soloDir);
    expect(paths["@kw4r3n/triad-core"]).toEqual([BUNDLED_CORE_ENTRY]);
    expect(paths["@kw4r3n/triad-core/internal"]).toEqual([BUNDLED_CORE_INTERNAL_ENTRY]);
    expect(paths["@kw4r3n/triad-std"]).toEqual([BUNDLED_STD_ENTRY]);
    expect(paths["@kw4r3n/triad-std/node"]).toEqual([BUNDLED_STD_NODE_TYPES]);
    expect(paths["@kw4r3n/triad-std/browser"]).toEqual([
      join(dirname(BUNDLED_STD_ENTRY), "browser.d.ts"),
    ]);
    expect(paths["@kw4r3n/triad-std/detmath"]).toEqual([
      join(dirname(BUNDLED_STD_ENTRY), "detmath.ts"),
    ]);
    expect(paths["@kw4r3n/triad-compiler"]).toBeUndefined();

    expect(resolveExternalPackageEntry("@kw4r3n/triad-std/detmath", soloDir, "runtime")).toBe(
      join(dirname(BUNDLED_STD_ENTRY), "detmath.ts"),
    );
    expect(resolveExternalPackageEntry("@kw4r3n/triad-std/node", soloDir, "runtime")).toBe(
      BUNDLED_STD_NODE_ENTRY,
    );
    expect(resolveExternalPackageEntry("@kw4r3n/triad-std/node", soloDir, "types")).toBe(
      BUNDLED_STD_NODE_TYPES,
    );

    // Installing node_modules/@kw4r3n/triad-std overrides bundled @kw4r3n/triad-std* in both helpers
    const localStdDir = join(soloDir, "node_modules/@kw4r3n/triad-std");
    mkdirSync(join(localStdDir, "src"), { recursive: true });
    writeFileSync(join(localStdDir, "src/index.ts"), "export const localStd = true;\n");
    writeFileSync(
      join(localStdDir, "package.json"),
      JSON.stringify({
        name: "@kw4r3n/triad-std",
        type: "module",
        exports: { ".": "./src/index.ts" },
      }),
    );

    const afterInstall = listBundledTriadTypePaths(soloDir);
    expect(afterInstall["@kw4r3n/triad-core"]).toEqual([BUNDLED_CORE_ENTRY]);
    expect(afterInstall["@kw4r3n/triad-std"]).toBeUndefined();
    expect(afterInstall["@kw4r3n/triad-std/detmath"]).toBeUndefined();
    expect(resolveExternalPackageEntry("@kw4r3n/triad-std", soloDir, "runtime")).toBe(
      join(localStdDir, "src/index.ts"),
    );
    expect(resolveExternalPackageEntry("@kw4r3n/triad-std/detmath", soloDir, "runtime")).toBeUndefined();
  });

  test("tsFileContainsStrictOrRtDirective distinguishes real directives from strings/comments and respects cache invalidation", () => {
    const dir = makeTempDir("triad-dir-scan-");
    const stdSrc = dirname(BUNDLED_STD_ENTRY);

    expect(tsFileContainsStrictOrRtDirective(join(stdSrc, "detmath.ts"))).toBe(true);
    expect(tsFileContainsStrictOrRtDirective(join(stdSrc, "index.ts"))).toBe(false);
    expect(tsFileContainsStrictOrRtDirective(join(stdSrc, "node.ts"))).toBe(false);
    expect(tsFileContainsStrictOrRtDirective(join(stdSrc, "browser.ts"))).toBe(false);
    expect(tsFileContainsStrictOrRtDirective(BUNDLED_CORE_ENTRY)).toBe(false);
    expect(tsFileContainsStrictOrRtDirective(BUNDLED_CORE_INTERNAL_ENTRY)).toBe(false);
    expect(tsFileContainsStrictOrRtDirective(BUNDLED_STD_NODE_TYPES)).toBe(false);

    const fnBodyRt = join(dir, "fn_body_rt.ts");
    writeFileSync(
      fnBodyRt,
      `import type { f64 } from "@kw4r3n/triad-core";
export function calc(x: f64): f64 {
  "use strict";
  "use rt";
  return x + 1;
}
`,
    );
    expect(tsFileContainsStrictOrRtDirective(fnBodyRt)).toBe(true);

    const methodOwned = join(dir, "method_owned.ts");
    writeFileSync(
      methodOwned,
      `export const helper = {
  run() {
    'use owned';
    return 1;
  },
};
`,
    );
    expect(tsFileContainsStrictOrRtDirective(methodOwned)).toBe(true);

    const falsePositives = join(dir, "false_pos.ts");
    writeFileSync(
      falsePositives,
      `// "use rt";
/* "use owned"; */
export const msg = "use rt";
export const tpl = \`"use owned"\`;
export const re = /{"use rt";}/g;
export const obj = { "use rt": 1, a: "use owned" };
export const arr = ["use rt", "use owned"];
export type Tag = "use rt" | "use owned";
export class Box {
  "use rt": number = 1;
}
export function later(): number {
  const x = 1;
  "use rt";
  return x;
}
`,
    );
    expect(tsFileContainsStrictOrRtDirective(falsePositives)).toBe(false);

    const tplNestedRt = join(dir, "tpl_nested_rt.ts");
    writeFileSync(
      tplNestedRt,
      "export const s = `a ${1} b ${(() => {\n  'use rt'\n  return 2\n})()} c`;\n",
    );
    expect(tsFileContainsStrictOrRtDirective(tplNestedRt)).toBe(true);

    // Cache invalidates when file content & stat change
    const mutableFile = join(dir, "mutable.ts");
    writeFileSync(mutableFile, "export const v = 1;\n");
    expect(tsFileContainsStrictOrRtDirective(mutableFile)).toBe(false);
    writeFileSync(mutableFile, '"use rt";\nexport function v(): number { return 1; }\n');
    const future = new Date(Date.now() + 5000);
    utimesSync(mutableFile, future, future);
    expect(tsFileContainsStrictOrRtDirective(mutableFile)).toBe(true);
  });
});

describe("Stage 5B-1b: @kw4r3n/triad-std/detmath 1-TU differential & rtAudioKernel verification", () => {
  test("all 10 detmath functions + IEEE-754 edge cases + rtAudioKernel pass triad test --backend=both with live_allocs=0 and zero E7003", async () => {
    const soloDir = makeTempDir("triad-detmath-standalone-");
    const appFile = join(soloDir, "detmath_tu.ts");

    const ref = {
      sin05: detmath.sin(0.5),
      cos05: detmath.cos(0.5),
      tan05: detmath.tan(0.5),
      atan05: detmath.atan(-0.75),
      atan2v: detmath.atan2(-0.75, 0.5),
      exp025: detmath.exp(0.25),
      log2v: detmath.log(2.0),
      log10v: detmath.log10(1000.0),
      pow23: detmath.pow(2.5, 3.0),
      tanh05: detmath.tanh(0.5),
      sin1e20: detmath.sin(1e20),
      cos1e20: detmath.cos(1e20),
      tan1e20: detmath.tan(1e20),
      atan2NegZeroNegOne: detmath.atan2(-0, -1),
      osc0: detmath.tanh(detmath.sin(0.0) * 1.5),
      osc1: detmath.tanh(detmath.sin(0.25) * 1.5),
      osc2: detmath.tanh(detmath.sin(0.5) * 1.5),
      osc3: detmath.tanh(detmath.sin(0.75) * 1.5),
    };

    writeFileSync(
      appFile,
      `import { OwnedStruct, f32, rtAudioKernel, test, usize, type Mut, type Slice, type Test, type f64, type usize as Usize } from "@kw4r3n/triad-core";
import { atan, atan2, cos, exp, log, log10, pow, sin, tan, tanh } from "@kw4r3n/triad-std/detmath";

type OscState = {
  phase: f64;
  readonly inc: f64;
};

function makeOscState(phase: f64, inc: f64): OwnedStruct<OscState> {
  "use owned";
  return OwnedStruct.create<OscState>({ phase, inc });
}

function rtRenderOsc(state: Mut<OwnedStruct<OscState>>, out: Mut<Slice<f32>>, frames: Usize): void {
  "use rt";
  let i: Usize = usize(0);
  while (i < frames) {
    out.set(i, f32(tanh(sin(state.phase) * 1.5)));
    state.phase += state.inc;
    i += usize(1);
  }
}

const oscKernel = rtAudioKernel(rtRenderOsc);

function rtEvalAll(x: f64, y: f64): f64 {
  "use rt";
  return sin(x) + cos(x) + tan(x) + atan(y) + atan2(y, x) + exp(0.25) + log(2.0) + log10(1000.0) + pow(2.5, 3.0) + tanh(x);
}

test("all 10 detmath functions match Math.* and JS detmath values", (t: Test) => {
  const eps = 1e-12;
  t.ok(Math.abs(sin(0.5) - Math.sin(0.5)) < eps);
  t.ok(Math.abs(cos(0.5) - Math.cos(0.5)) < eps);
  t.ok(Math.abs(tan(0.5) - Math.tan(0.5)) < eps);
  t.ok(Math.abs(atan(-0.75) - Math.atan(-0.75)) < eps);
  t.ok(Math.abs(atan2(-0.75, 1.25) - Math.atan2(-0.75, 1.25)) < eps);
  t.ok(Math.abs(exp(0.25) - Math.exp(0.25)) < eps);
  t.ok(Math.abs(log(2.0) - Math.log(2.0)) < eps);
  t.ok(Math.abs(log10(1000.0) - Math.log10(1000.0)) < eps);
  t.ok(Math.abs(pow(2.5, 3.0) - Math.pow(2.5, 3.0)) < eps);
  t.ok(Math.abs(tanh(0.5) - Math.tanh(0.5)) < eps);

  const sum = rtEvalAll(0.5, -0.75);
  const expectedSum = ${ref.sin05 + ref.cos05 + ref.tan05 + ref.atan05 + ref.atan2v + ref.exp025 + ref.log2v + ref.log10v + ref.pow23 + ref.tanh05};
  t.ok(Math.abs(sum - expectedSum) < eps);
});

test("detmath IEEE-754 edge cases across managed and use rt", (t: Test) => {
  t.ok(Object.is(sin(0), 0));
  t.ok(Object.is(sin(-0), -0));
  t.eq(cos(0), 1);
  t.eq(cos(-0), 1);
  t.ok(Object.is(tan(0), 0));
  t.ok(Object.is(tan(-0), -0));
  t.ok(Object.is(atan(-0), -0));
  t.ok(Object.is(tanh(-0), -0));
  t.ok(Number.isNaN(sin(Number.NaN)));
  t.ok(Number.isNaN(sin(Number.POSITIVE_INFINITY)));
  t.ok(Number.isNaN(sin(Number.NEGATIVE_INFINITY)));
  t.ok(Number.isNaN(cos(Number.POSITIVE_INFINITY)));
  t.ok(Number.isNaN(tan(Number.NEGATIVE_INFINITY)));
  t.ok(Math.abs(sin(1e20) - ${ref.sin1e20}) < 1e-12);
  t.ok(Math.abs(cos(1e20) - ${ref.cos1e20}) < 1e-12);
  t.ok(Math.abs(tan(1e20) - ${ref.tan1e20}) < 1e-12);
  t.ok(Math.abs(sin(1e20) - Math.sin(1e20)) < 1e-12);
  t.ok(Math.abs(cos(1e20) - Math.cos(1e20)) < 1e-12);
  t.ok(Number.isNaN(log(-1)));
  t.eq(log(0), Number.NEGATIVE_INFINITY);
  t.eq(log(Number.POSITIVE_INFINITY), Number.POSITIVE_INFINITY);
  t.eq(exp(Number.POSITIVE_INFINITY), Number.POSITIVE_INFINITY);
  t.eq(exp(Number.NEGATIVE_INFINITY), 0);
  t.ok(Number.isNaN(pow(-2, 0.5)));
  t.eq(pow(Number.NaN, 0), 1);
  t.ok(Number.isNaN(pow(1, Number.POSITIVE_INFINITY)));
  t.eq(atan2(-0, -1), ${ref.atan2NegZeroNegOne});
  t.ok(Object.is(atan2(-0, 1), -0));
  t.eq(tanh(Number.POSITIVE_INFINITY), 1);
  t.eq(tanh(Number.NEGATIVE_INFINITY), -1);
});

test("detmath called from rtAudioKernel across C and Wasm", (t: Test) => {
  using box = oscKernel.init(makeOscState(0.0, 0.25));
  const out = new Float32Array(4);
  box.render(out, usize(4));
  t.ok(Math.abs((out[0] ?? 0) - ${ref.osc0}) < 1e-6);
  t.ok(Math.abs((out[1] ?? 0) - ${ref.osc1}) < 1e-6);
  t.ok(Math.abs((out[2] ?? 0) - ${ref.osc2}) < 1e-6);
  t.ok(Math.abs((out[3] ?? 0) - ${ref.osc3}) < 1e-6);
});
`,
    );

    const chk = checkFile(appFile);
    expect(chk.diagnostics).toEqual([]);

    const runRes = await runTestFile(appFile, {
      session: getSession(),
      backend: "both",
      nativeOptions: { cacheDir: join(soloDir, "c-cache") },
      wasmOptions: { cacheDir: join(soloDir, "w-cache") },
    });
    expect(runRes.diagnostics).toEqual([]);
    expect(runRes.results.length).toBe(3);
    expect(runRes.results.filter((r) => !r.ok)).toEqual([]);

    const cliOut = await runCli(["test", "--backend=both", "--json", appFile]);
    expect(cliOut.code).toBe(0);
    const msgs = parseNdjson<{ kind: string; ok?: boolean; passed?: number; failed?: number }>(cliOut.stdout);
    const summary = msgs.find((m) => m.kind === "summary");
    expect(summary).toEqual({ kind: "summary", passed: 3, failed: 0 });
  }, 45_000);
});

describe("Stage 5B-1b: generic third-party 1-TU external .ts package inclusion", () => {
  test("node_modules/ext-rt-dsp with package.json exports -> .ts containing use rt works in check, test --backend=both, and build --target=node", async () => {
    const projDir = makeTempDir("triad-ext-rt-pkg-");
    writeStrictConfig(projDir);

    // Link @kw4r3n/triad-core and @kw4r3n/triad-std into project node_modules so tsconfig with "types": [] resolves them cleanly
    const triadScope = join(projDir, "node_modules/@kw4r3n");
    mkdirSync(triadScope, { recursive: true });
    symlinkSync(join(REPO_ROOT, "packages/core"), join(triadScope, "triad-core"), "dir");
    symlinkSync(join(REPO_ROOT, "packages/std"), join(triadScope, "triad-std"), "dir");

    // Third-party package in node_modules with both direct "use rt" entry and barrel re-export entry
    const extPkgDir = join(projDir, "node_modules/ext-rt-dsp");
    mkdirSync(join(extPkgDir, "src"), { recursive: true });
    writeFileSync(
      join(extPkgDir, "package.json"),
      JSON.stringify({
        name: "ext-rt-dsp",
        version: "1.0.0",
        type: "module",
        exports: {
          ".": { types: "./src/index.ts", import: "./src/index.ts", default: "./src/index.ts" },
          "./barrel": "./src/barrel.ts",
        },
      }),
    );
    writeFileSync(
      join(extPkgDir, "src/index.ts"),
      `import type { f64 } from "@kw4r3n/triad-core";
import { tanh } from "@kw4r3n/triad-std/detmath";

export function extWaveShape(x: f64, drive: f64): f64 {
  "use rt";
  return tanh(x * drive);
}
`,
    );
    writeFileSync(
      join(extPkgDir, "src/clip.ts"),
      `import type { f64 } from "@kw4r3n/triad-core";

export function rtHardClip(x: f64, limit: f64): f64 {
  "use rt";
  if (x > limit) return limit;
  if (x < -limit) return -limit;
  return x;
}
`,
    );
    writeFileSync(
      join(extPkgDir, "src/barrel.ts"),
      `export { rtHardClip } from "./clip.ts";\n`,
    );

    const userEntry = join(projDir, "user_dsp.ts");
    const expectedUnclipped = detmath.tanh(0.4 * 2.0);
    writeFileSync(
      userEntry,
      `import { f32, rtAudioKernel, test, usize, type Mut, type Slice, type Test, type f64, type usize as Usize } from "@kw4r3n/triad-core";
import { extWaveShape } from "ext-rt-dsp";
import { rtHardClip } from "ext-rt-dsp/barrel";

type DspState = { readonly drive: f64; readonly limit: f64 };

function rtProcess(state: DspState, out: Mut<Slice<f32>>, frames: Usize): void {
  "use rt";
  const n: Usize = frames < out.length ? frames : out.length;
  let i: Usize = usize(0);
  while (i < n) {
    const shaped = extWaveShape(0.4, state.drive);
    out.set(i, f32(rtHardClip(shaped, state.limit)));
    i += usize(1);
  }
}

const dspKernel = rtAudioKernel(rtProcess);

export function runDsp(x: f64): f64 {
  return rtHardClip(extWaveShape(x, 2.0), 0.9);
}

test("external 1-TU rt package works in managed, use rt, and rtAudioKernel", (t: Test) => {
  t.ok(Math.abs(runDsp(0.4) - ${expectedUnclipped}) < 1e-12);
  t.eq(runDsp(10.0), 0.9);
  using box = dspKernel.init({ drive: 2.0, limit: 0.9 });
  const out = new Float32Array(2);
  box.render(out, usize(2));
  t.ok(Math.abs((out[0] ?? 0) - ${expectedUnclipped}) < 1e-6);
  t.ok(Math.abs((out[1] ?? 0) - ${expectedUnclipped}) < 1e-6);
});
`,
    );

    // 1. triad check: zero diagnostics & zero E7003
    const chk = await runCli(["check", "--json", userEntry]);
    expect(chk.stdout.trim()).toBe("");
    expect(chk.code).toBe(0);

    // 2. triad test --backend=both
    const tst = await runCli(["test", "--backend=both", "--json", userEntry]);
    const tstMsgs = parseNdjson<{ kind: string; failed?: number; passed?: number }>(tst.stdout);
    expect(tst.stderr).toBe("");
    expect(tstMsgs.filter((m) => m.kind === "diagnostic")).toEqual([]);
    expect(tstMsgs.find((m) => m.kind === "summary")).toEqual({
      kind: "summary",
      passed: 1,
      failed: 0,
    });
    expect(tst.code).toBe(0);

    // 3. triad build --target=node (--release) and execute built app.js
    const outDir = join(projDir, "dist-node");
    const built = await buildProject({
      entryFile: userEntry,
      outDir,
      target: "node",
      backend: "c",
      mode: "lib",
      release: true,
      session: getSession(),
      nativeOptions: { cacheDir: join(projDir, "c-cache") },
    });
    expect(built.diagnostics).toEqual([]);
    const appJsUrl = pathToFileURL(join(outDir, "app.js")).href;
    const out = execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `const { load } = await import(${JSON.stringify(appJsUrl)});
const app = await load();
try {
  console.log(JSON.stringify({ v: app.exports.runDsp(0.4), clipped: app.exports.runDsp(10.0) }));
} finally {
  await app.stop();
}`,
      ],
      { encoding: "utf8" },
    );
    const parsedOut = JSON.parse(out.trim()) as { v: number; clipped: number };
    expect(Math.abs(parsedOut.v - expectedUnclipped)).toBeLessThan(1e-12);
    expect(parsedOut.clipped).toBe(0.9);
  }, 45_000);

  test("managed @kw4r3n/triad-std/browser outside TU and @kw4r3n/triad-std/detmath 1-TU work together in node_modules project and triad run", async () => {
    const dir = makeTempDir("triad-subpath-run-");
    const triadScope = join(dir, "node_modules/@kw4r3n");
    mkdirSync(triadScope, { recursive: true });
    symlinkSync(join(REPO_ROOT, "packages/core"), join(triadScope, "triad-core"), "dir");
    symlinkSync(join(REPO_ROOT, "packages/std"), join(triadScope, "triad-std"), "dir");

    const appFile = join(dir, "app.ts");
    const expectedSin = detmath.sin(0.5);
    writeFileSync(
      appFile,
      `import { test, type HostCaps, type Test } from "@kw4r3n/triad-core";
import { createBrowserStd } from "@kw4r3n/triad-std/browser";
import { sin } from "@kw4r3n/triad-std/detmath";

export function main(host: HostCaps): number {
  const b = createBrowserStd({ js: host.js });
  b.log.info(String(sin(0.5)));
  return Math.abs(sin(0.5) - ${expectedSin}) < 1e-12 ? 0 : 1;
}

test("browser subpath + detmath 1-TU in node_modules project", (t: Test) => {
  const b = createBrowserStd({ js: t.js() });
  t.ok(typeof b.clock.nowMs() === "number");
  t.ok(Math.abs(sin(0.5) - ${expectedSin}) < 1e-12);
});
`,
    );

    const testRes = await runTestFile(appFile, {
      session: getSession(),
      backend: "both",
      nativeOptions: { cacheDir: join(dir, "c-cache") },
      wasmOptions: { cacheDir: join(dir, "w-cache") },
    });
    expect(testRes.diagnostics).toEqual([]);
    expect(testRes.results).toEqual([
      { name: "browser subpath + detmath 1-TU in node_modules project", ok: true },
    ]);

    const runRes = await runCli(["run", "--json", appFile]);
    expect(runRes.code).toBe(0);
    const msgs = parseNdjson<{ kind: string; exitCode?: number }>(runRes.stdout);
    expect(msgs.find((m) => m.kind === "run")?.exitCode).toBe(0);
  }, 45_000);
});
