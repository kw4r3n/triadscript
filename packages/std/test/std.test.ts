import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Trap, type Capability, type Js } from "@kw4r3n/triad-core";
import { createHostJs } from "@kw4r3n/triad-core/internal";
import {
  FakeClock,
  FakeFs,
  FakeProc,
  Json,
  MemoryLog,
  SeededRandom,
  Utf8,
  createFakeStd,
  type Clock,
  type Fs,
  type Log,
  type Proc,
  type Random,
} from "@kw4r3n/triad-std";
import {
  createNodeClock,
  createNodeFs,
  createNodeLog,
  createNodeProc,
  createNodeRandom,
  createNodeStd,
  type NodeStdCaps,
} from "@kw4r3n/triad-std/node";
import { afterEach, describe, expect, test } from "vitest";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

const tempDirs: string[] = [];
function makeTempDir(prefix = "triad-std-test-"): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function expectTrapT003(fn: () => unknown): void {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(Trap);
    expect((e as Trap).code).toBe("T003");
    return;
  }
  expect.unreachable("expected Trap(T003)");
}

describe("Json", () => {
  test("parses valid JSON and returns SyntaxError Result.err on malformed input", () => {
    const okObj = Json.parse('{"name":"triad","count":3,"flags":[true,null]}');
    expect(okObj).toEqual({
      kind: "ok",
      value: { name: "triad", count: 3, flags: [true, null] },
    });

    const bad = Json.parse("{bad json");
    expect(bad.kind).toBe("err");
    if (bad.kind === "err") {
      expect(bad.error.code).toBe("SyntaxError");
      expect(bad.error.message.length).toBeGreaterThan(0);
    }
  });

  test("stringifies values with optional spacing and catches circular, BigInt, and undefined errors", () => {
    expect(Json.stringify({ a: 1, b: ["x"] })).toEqual({
      kind: "ok",
      value: '{"a":1,"b":["x"]}',
    });
    expect(Json.stringify({ a: 1 }, 2)).toEqual({
      kind: "ok",
      value: '{\n  "a": 1\n}',
    });

    const circular: Record<string, unknown> = { ok: true };
    circular.self = circular;
    const circRes = Json.stringify(circular);
    expect(circRes.kind).toBe("err");
    if (circRes.kind === "err") {
      expect(circRes.error.code).toBe("TypeError");
      expect(circRes.error.message.length).toBeGreaterThan(0);
    }

    const bigRes = Json.stringify({ id: 42n });
    expect(bigRes.kind).toBe("err");
    if (bigRes.kind === "err") {
      expect(bigRes.error.code).toBe("TypeError");
      expect(bigRes.error.message).toMatch(/BigInt/i);
    }

    const undefRes = Json.stringify(undefined);
    expect(undefRes.kind).toBe("err");
    if (undefRes.kind === "err") {
      expect(undefRes.error.code).toBe("TypeError");
    }

    const fnRes = Json.stringify(() => 123);
    expect(fnRes.kind).toBe("err");
    if (fnRes.kind === "err") {
      expect(fnRes.error.code).toBe("TypeError");
    }
  });

  test("stringify rethrows Triad Trap from toJSON and converts ordinary Error to Result.err", () => {
    const trapsObj = {
      toJSON() {
        throw new Trap("T006", "trap inside toJSON");
      },
    };
    expect(() => Json.stringify(trapsObj)).toThrow(Trap);

    const errObj = {
      toJSON() {
        throw new RangeError("bad range");
      },
    };
    const res = Json.stringify(errObj);
    expect(res).toEqual({
      kind: "err",
      error: { code: "RangeError", message: "bad range" },
    });
  });
});

describe("Fake* test doubles", () => {
  test("FakeFs supports text, binary, atomic writes, directories, stat, rename, and remove", () => {
    const clock = new FakeClock(100);
    const fs = new FakeFs({
      clock,
      files: {
        "/seed/hello.txt": "seeded",
      },
    });

    expect(fs.exists("/seed/hello.txt")).toBe(true);
    expect(fs.readText("/seed/hello.txt")).toEqual({ kind: "ok", value: "seeded" });
    expect(fs.exists("")).toBe(false);

    expect(fs.mkdir("/app/logs")).toEqual({
      kind: "err",
      error: expect.objectContaining({ code: "ENOENT" }),
    });
    expect(fs.mkdir("/app/logs", { recursive: true })).toEqual({ kind: "ok", value: undefined });
    expect(fs.mkdir("/app/logs")).toEqual({
      kind: "err",
      error: expect.objectContaining({ code: "EEXIST" }),
    });

    clock.advance(50);
    expect(fs.writeTextAtomic("/app/logs/run.txt", "hello 世界 😀")).toEqual({
      kind: "ok",
      value: undefined,
    });
    expect(fs.readText("/app/logs/run.txt")).toEqual({
      kind: "ok",
      value: "hello 世界 😀",
    });

    // Atomic overwrite replaces content and fails cleanly when parent is missing or target is dir
    clock.advance(25);
    expect(fs.writeTextAtomic("/app/logs/run.txt", "v2")).toEqual({ kind: "ok", value: undefined });
    expect(fs.readText("/app/logs/run.txt")).toEqual({ kind: "ok", value: "v2" });

    const missingParent = fs.writeTextAtomic("/app/nope/x.txt", "bad");
    expect(missingParent.kind).toBe("err");
    if (missingParent.kind === "err") expect(missingParent.error.code).toBe("ENOENT");

    const dirWrite = fs.writeBytesAtomic("/app/logs", new Uint8Array([1, 2]));
    expect(dirWrite.kind).toBe("err");
    if (dirWrite.kind === "err") expect(dirWrite.error.code).toBe("EISDIR");

    // Binary writes & defensive copy isolation
    const payload = new Uint8Array([0, 1, 127, 128, 255]);
    expect(fs.writeBytesAtomic("/app/logs/data.bin", payload)).toEqual({
      kind: "ok",
      value: undefined,
    });
    payload[0] = 99;
    const readBack = fs.readBytes("/app/logs/data.bin");
    expect(readBack).toEqual({
      kind: "ok",
      value: new Uint8Array([0, 1, 127, 128, 255]),
    });
    if (readBack.kind === "ok") {
      readBack.value[1] = 88;
      expect(fs.readBytes("/app/logs/data.bin")).toEqual({
        kind: "ok",
        value: new Uint8Array([0, 1, 127, 128, 255]),
      });
    }

    // Invalid UTF-8 replacement
    expect(fs.writeBytes("/app/logs/badutf8.bin", new Uint8Array([0xe2, 0x82, 0x41, 0xff]))).toEqual({
      kind: "ok",
      value: undefined,
    });
    expect(fs.readText("/app/logs/badutf8.bin")).toEqual({
      kind: "ok",
      value: "\uFFFDA\uFFFD",
    });

    // Stat returns bigint size and clock mtimeMs
    const st = fs.stat("/app/logs/data.bin");
    expect(st).toEqual({
      kind: "ok",
      value: { kind: "file", size: 5n, mtimeMs: 175 },
    });

    // readDir is sorted
    expect(fs.readDir("/app/logs")).toEqual({
      kind: "ok",
      value: [
        { name: "badutf8.bin", kind: "file" },
        { name: "data.bin", kind: "file" },
        { name: "run.txt", kind: "file" },
      ],
    });

    // rename file & directory, plus error guards
    expect(fs.rename("/app/logs/run.txt", "/app/logs/run2.txt")).toEqual({
      kind: "ok",
      value: undefined,
    });
    expect(fs.exists("/app/logs/run.txt")).toBe(false);
    expect(fs.readText("/app/logs/run2.txt")).toEqual({ kind: "ok", value: "v2" });

    expect(fs.rename("/app", "/app/logs/sub")).toEqual({
      kind: "err",
      error: expect.objectContaining({ code: "EINVAL" }),
    });
    expect(fs.rename("/app/logs", "/app/archive")).toEqual({ kind: "ok", value: undefined });
    expect(fs.readText("/app/archive/run2.txt")).toEqual({ kind: "ok", value: "v2" });

    // remove requires recursive for dirs
    expect(fs.remove("/app")).toEqual({
      kind: "err",
      error: expect.objectContaining({ code: "EISDIR" }),
    });
    expect(fs.remove("/app", { recursive: true })).toEqual({ kind: "ok", value: undefined });
    expect(fs.exists("/app")).toBe(false);
    expect(fs.remove("/missing")).toEqual({
      kind: "err",
      error: expect.objectContaining({ code: "ENOENT" }),
    });
  });

  test("FakeProc records invocations, enforces option validation, and exposes env/cwd/args", async () => {
    const proc = new FakeProc({
      cwd: "/work",
      env: { MODE: "test" },
      args: ["--flag", "val"],
      onRun(program, args, opts) {
        return {
          kind: "ok",
          value: {
            exitCode: 0,
            stdout: `${program}:${args.join(",")}:${opts?.stdin ?? ""}`,
            stderr: "",
            timedOut: false,
          },
        };
      },
    });

    expect(proc.cwd()).toBe("/work");
    expect(proc.args()).toEqual(["--flag", "val"]);
    expect(proc.env("MODE")).toBe("test");
    expect(proc.env("MISSING")).toBeUndefined();
    expect(proc.env("toString")).toBeUndefined();

    const okRun = await proc.run("gzlog", ["--in", "a.gz"], {
      stdin: "line1\n",
      timeoutMs: 1000,
    });
    expect(okRun).toEqual({
      kind: "ok",
      value: {
        exitCode: 0,
        stdout: "gzlog:--in,a.gz:line1\n",
        stderr: "",
        timedOut: false,
      },
    });
    expect(proc.calls).toHaveLength(1);
    expect(proc.calls[0]).toEqual({
      program: "gzlog",
      args: ["--in", "a.gz"],
      opts: { stdin: "line1\n", timeoutMs: 1000 },
    });

    const badProg = await proc.run("", []);
    expect(badProg.kind).toBe("err");
    if (badProg.kind === "err") expect(badProg.error.code).toBe("EINVAL");

    const badTimeout = await proc.run("gzlog", [], { timeoutMs: -1 });
    expect(badTimeout.kind).toBe("err");
    if (badTimeout.kind === "err") expect(badTimeout.error.code).toBe("EINVAL");

    const unconfigured = new FakeProc();
    const missRun = await unconfigured.run("ls", []);
    expect(missRun.kind).toBe("err");
    if (missRun.kind === "err") expect(missRun.error.code).toBe("ENOENT");
  });

  test("FakeClock advances both nowMs and monotonicMs on sleep and advance", async () => {
    const clock = new FakeClock(1000, 50);
    expect(clock.nowMs()).toBe(1000);
    expect(clock.monotonicMs()).toBe(50);
    await clock.sleep(250);
    expect(clock.nowMs()).toBe(1250);
    expect(clock.monotonicMs()).toBe(300);
    clock.advance(75);
    expect(clock.nowMs()).toBe(1325);
    expect(clock.monotonicMs()).toBe(375);
    await clock.sleep(0);
    await clock.sleep(-50);
    await clock.sleep(Number.NaN);
    await clock.sleep(Number.POSITIVE_INFINITY);
    clock.advance(-10);
    expect(clock.nowMs()).toBe(1325);
    expect(clock.monotonicMs()).toBe(375);
  });

  test("Utf8 encodes and decodes ASCII, multi-byte UTF-8, and invalid sequences cleanly", () => {
    const sample = "Hello 日本語 🚀";
    const bytes = Utf8.encode(sample);
    expect(Utf8.decode(bytes)).toBe(sample);
    expect(Utf8.decodeStrict(bytes)).toBe(sample);
    const bad = new Uint8Array([0x41, 0xff, 0x42]);
    expect(Utf8.decode(bad)).toBe("A\uFFFD" + "B");
    expect(Utf8.decodeStrict(bad)).toBeUndefined();
  });

  test("SeededRandom produces deterministic sequences per seed", () => {
    const r1 = new SeededRandom(123456);
    const r2 = new SeededRandom(123456);
    const r3 = new SeededRandom(654321);

    for (let i = 0; i < 10; i += 1) {
      const u1 = r1.nextU32();
      const u2 = r2.nextU32();
      expect(u1).toBe(u2);
      expect(Number.isInteger(u1)).toBe(true);
      expect(u1).toBeGreaterThanOrEqual(0);
      expect(u1).toBeLessThanOrEqual(0xffff_ffff);

      const f1 = r1.nextF64();
      const f2 = r2.nextF64();
      expect(f1).toBe(f2);
      expect(f1).toBeGreaterThanOrEqual(0);
      expect(f1).toBeLessThan(1);
    }
    expect(r3.nextU32()).not.toBe(new SeededRandom(123456).nextU32());

    const b1 = new Uint8Array(7);
    const b2 = new Uint8Array(7);
    r1.fillBytes(b1);
    r2.fillBytes(b2);
    expect(b1).toEqual(b2);
    expect(b1.some((v) => v !== 0)).toBe(true);

    const empty = new Uint8Array(0);
    r1.fillBytes(empty);
    expect(empty.length).toBe(0);
  });

  test("MemoryLog captures levels in order and returns defensive copies", () => {
    const log = new MemoryLog();
    log.info("started");
    log.warn("slow");
    log.error("failed");

    const snap = log.entries();
    expect(snap).toEqual([
      { level: "info", message: "started" },
      { level: "warn", message: "slow" },
      { level: "error", message: "failed" },
    ]);
    snap.pop();
    expect(log.entries()).toHaveLength(3);
    log.clear();
    expect(log.entries()).toEqual([]);
  });

  test("createFakeStd wires all five capability doubles together", async () => {
    const std = createFakeStd({ startMs: 500, seed: 7 });
    const caps: {
      readonly fs: Fs;
      readonly proc: Proc;
      readonly clock: Clock;
      readonly random: Random;
      readonly log: Log;
      readonly __checkCap: Capability;
    } = {
      fs: std.fs,
      proc: std.proc,
      clock: std.clock,
      random: std.random,
      log: std.log,
      __checkCap: std.fs,
    };
    expect(caps.__checkCap.__triadCapability).toBe(true);
    await std.clock.sleep(25);
    std.fs.writeText("/out.txt", "ok");
    expect(std.fs.stat("/out.txt")).toEqual({
      kind: "ok",
      value: { kind: "file", size: 2n, mtimeMs: 525 },
    });
  });
});

describe("@kw4r3n/triad-std/node real adapters", () => {
  test("all Node factories trap T003 on invalid Js capability", () => {
    const badValues: unknown[] = [
      null,
      undefined,
      42,
      "js",
      {},
      { __triadJs: false },
      { __triadCapability: true, __triadJs: true },
      { __triadCapability: true, __triadJs: true, try: () => {} },
      { __triadCapability: true, __triadJs: true, tryAsync: async () => {} },
      { __triadCapability: true, __triadJs: true, try: "not-fn", tryAsync: () => {} },
      () => {},
    ];
    for (const bad of badValues) {
      const fakeJs = bad as Js;
      expectTrapT003(() => createNodeFs(fakeJs));
      expectTrapT003(() => createNodeProc(fakeJs));
      expectTrapT003(() => createNodeClock(fakeJs));
      expectTrapT003(() => createNodeRandom(fakeJs));
      expectTrapT003(() => createNodeLog(fakeJs));
      expectTrapT003(() => createNodeStd({ js: fakeJs }));
    }
    expectTrapT003(() => createNodeStd(null as unknown as { readonly js: Js }));
  });

  test("createNodeFs performs real temp-dir file I/O, symlinks, atomic writes, and temp cleanup on error", () => {
    const dir = makeTempDir("triad-node-fs-");
    const fs = createNodeFs(createHostJs());

    const nested = join(dir, "a", "b");
    expect(fs.mkdir(nested).kind).toBe("err");
    expect(fs.mkdir(nested, { recursive: true })).toEqual({ kind: "ok", value: undefined });
    expect(fs.exists(nested)).toBe(true);

    const txtPath = join(nested, "hello.txt");
    expect(fs.writeText(txtPath, "hello triad\n").kind).toBe("ok");
    expect(fs.readText(txtPath)).toEqual({ kind: "ok", value: "hello triad\n" });

    // Atomic text & binary overwrite leaves zero stray temp files
    expect(fs.writeTextAtomic(txtPath, "atomic v2").kind).toBe("ok");
    expect(fs.readText(txtPath)).toEqual({ kind: "ok", value: "atomic v2" });

    const binPath = join(nested, "bytes.bin");
    const raw = new Uint8Array([0, 42, 255, 13]);
    expect(fs.writeBytesAtomic(binPath, raw).kind).toBe("ok");
    const binRes = fs.readBytes(binPath);
    expect(binRes.kind).toBe("ok");
    if (binRes.kind === "ok") {
      expect(binRes.value).toBeInstanceOf(Uint8Array);
      expect(Buffer.isBuffer(binRes.value)).toBe(false);
      expect(binRes.value).toEqual(raw);
    }

    // Symlink detection via stat & readDir
    const linkPath = join(nested, "hello.link");
    symlinkSync(txtPath, linkPath);
    const linkStat = fs.stat(linkPath);
    expect(linkStat.kind).toBe("ok");
    if (linkStat.kind === "ok") {
      expect(linkStat.value.kind).toBe("symlink");
      expect(typeof linkStat.value.size).toBe("bigint");
      expect(typeof linkStat.value.mtimeMs).toBe("number");
    }

    const dirList = fs.readDir(nested);
    expect(dirList).toEqual({
      kind: "ok",
      value: [
        { name: "bytes.bin", kind: "file" },
        { name: "hello.link", kind: "symlink" },
        { name: "hello.txt", kind: "file" },
      ],
    });

    // Atomic write targeting an existing directory must fail AND clean up its temp file
    const targetDir = join(dir, "existing-dir");
    expect(fs.mkdir(targetDir).kind).toBe("ok");
    const failTextAtomic = fs.writeTextAtomic(targetDir, "should fail");
    expect(failTextAtomic.kind).toBe("err");
    const failBytesAtomic = fs.writeBytesAtomic(targetDir, new Uint8Array([1, 2, 3]));
    expect(failBytesAtomic.kind).toBe("err");
    expect(readdirSync(dir).filter((name) => name.includes(".triadtmp-"))).toEqual([]);

    // Rename & remove
    const movedPath = join(dir, "moved.txt");
    expect(fs.rename(txtPath, movedPath).kind).toBe("ok");
    expect(fs.exists(txtPath)).toBe(false);
    expect(fs.readText(movedPath)).toEqual({ kind: "ok", value: "atomic v2" });

    expect(fs.remove(nested).kind).toBe("err");
    expect(fs.remove(nested, { recursive: true })).toEqual({ kind: "ok", value: undefined });
    expect(fs.exists(nested)).toBe(false);
    expect(fs.remove(join(dir, "missing"))).toEqual({
      kind: "err",
      error: expect.objectContaining({ code: "ENOENT" }),
    });
  });

  test("createNodeProc runs processes, captures streams/stdin/env/exitCode, and enforces timeoutMs cleanly", async () => {
    const dir = makeTempDir("triad-node-proc-");
    const proc = createNodeProc(createHostJs(), ["--one", "two"]);

    expect(proc.cwd()).toBe(process.cwd());
    expect(proc.args()).toEqual(["--one", "two"]);
    expect(proc.env("PATH")).toBe(process.env.PATH);
    expect(proc.env("__TRIAD_MISSING_ENV_XYZ__")).toBeUndefined();
    expect(proc.env("toString")).toBeUndefined();

    const defaultArgsProc = createNodeProc(createHostJs());
    expect(defaultArgsProc.args()).toEqual(process.argv.slice(2));

    const okRes = await proc.run(
      process.execPath,
      [
        "-e",
        [
          'const fs = require("node:fs");',
          'const input = fs.readFileSync(0, "utf8");',
          'process.stdout.write(process.cwd() + "|" + process.env.TRIAD_TEST_ENV + "|" + input);',
          'process.stderr.write("warn-out");',
          "process.exit(3);",
        ].join(" "),
      ],
      {
        cwd: dir,
        env: { TRIAD_TEST_ENV: "hello-env" },
        stdin: "stdin-body",
        timeoutMs: 5000,
      },
    );
    expect(okRes.kind).toBe("ok");
    if (okRes.kind === "ok") {
      expect(okRes.value.exitCode).toBe(3);
      expect(okRes.value.stdout).toBe(`${dir}|hello-env|stdin-body`);
      expect(okRes.value.stderr).toBe("warn-out");
      expect(okRes.value.timedOut).toBe(false);
    }

    const timeoutRes = await proc.run(
      process.execPath,
      ["-e", "setTimeout(() => {}, 10000);"],
      { timeoutMs: 40 },
    );
    expect(timeoutRes.kind).toBe("ok");
    if (timeoutRes.kind === "ok") {
      expect(timeoutRes.value.timedOut).toBe(true);
    }

    const missingBin = await proc.run("triad-nonexistent-binary-0123456789", []);
    expect(missingBin.kind).toBe("err");
    if (missingBin.kind === "err") {
      expect(missingBin.error.code).toBe("ENOENT");
    }

    const badProg = await proc.run("", []);
    expect(badProg.kind).toBe("err");
    if (badProg.kind === "err") expect(badProg.error.code).toBe("EINVAL");

    const badTimeout = await proc.run(process.execPath, ["-e", ""], { timeoutMs: -5 });
    expect(badTimeout.kind).toBe("err");
    if (badTimeout.kind === "err") expect(badTimeout.error.code).toBe("EINVAL");
  });

  test("createNodeClock, createNodeRandom, createNodeLog, and createNodeStd work end-to-end", async () => {
    const std: NodeStdCaps = createNodeStd({ js: createHostJs(), args: ["arg0"] });

    expect(std.proc.args()).toEqual(["arg0"]);
    const t0 = std.clock.nowMs();
    const m0 = std.clock.monotonicMs();
    expect(t0).toBeGreaterThan(0);
    expect(m0).toBeGreaterThanOrEqual(0);
    await std.clock.sleep(10);
    expect(std.clock.nowMs()).toBeGreaterThanOrEqual(t0);
    expect(std.clock.monotonicMs()).toBeGreaterThan(m0);

    const u = std.random.nextU32();
    expect(Number.isInteger(u)).toBe(true);
    expect(u).toBeGreaterThanOrEqual(0);
    expect(u).toBeLessThanOrEqual(0xffff_ffff);
    const f = std.random.nextF64();
    expect(f).toBeGreaterThanOrEqual(0);
    expect(f).toBeLessThan(1);
    const bytes = new Uint8Array(32);
    std.random.fillBytes(bytes);
    expect(bytes.some((b) => b !== 0)).toBe(true);
    std.random.fillBytes(new Uint8Array(0));

    const outLines: string[] = [];
    const errLines: string[] = [];
    const origStdoutWrite = process.stdout.write.bind(process.stdout);
    const origStderrWrite = process.stderr.write.bind(process.stderr);
    process.stdout.write = ((chunk: string | Uint8Array): boolean => {
      outLines.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      return true;
    }) as typeof process.stdout.write;
    process.stderr.write = ((chunk: string | Uint8Array): boolean => {
      errLines.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      return true;
    }) as typeof process.stderr.write;
    try {
      std.log.info("info-msg");
      std.log.warn("warn-msg");
      std.log.error("err-msg");
    } finally {
      process.stdout.write = origStdoutWrite;
      process.stderr.write = origStderrWrite;
    }
    expect(outLines).toEqual(["info-msg\n"]);
    expect(errLines).toEqual(["warn-msg\n", "err-msg\n"]);
  });
});

describe("tsc --noEmit under types:[] and strict options without skipLibCheck", () => {
  test("typechecks a standalone project importing @kw4r3n/triad-std and @kw4r3n/triad-std/node", () => {
    const dir = makeTempDir("triad-std-tsc-");
    const triadScopeDir = join(dir, "node_modules", "@kw4r3n");
    mkdirSync(triadScopeDir, { recursive: true });
    symlinkSync(join(REPO_ROOT, "packages", "core"), join(triadScopeDir, "triad-core"), "dir");
    symlinkSync(join(REPO_ROOT, "packages", "std"), join(triadScopeDir, "triad-std"), "dir");

    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({ name: "triad-std-tsc-fixture", private: true, type: "module" }, null, 2),
      "utf8",
    );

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
            verbatimModuleSyntax: true,
            noEmit: true,
            types: [],
          },
          include: ["./app.ts"],
        },
        null,
        2,
      ),
      "utf8",
    );

    writeFileSync(
      join(dir, "tsconfig.bundler.json"),
      JSON.stringify(
        {
          compilerOptions: {
            target: "ES2024",
            lib: ["ES2024", "ESNext.Disposable"],
            module: "ESNext",
            moduleResolution: "Bundler",
            strict: true,
            noUncheckedIndexedAccess: true,
            exactOptionalPropertyTypes: true,
            allowImportingTsExtensions: true,
            verbatimModuleSyntax: true,
            noEmit: true,
            types: [],
            paths: {
              "@kw4r3n/triad-core": [join(REPO_ROOT, "packages", "core", "src", "index.ts")],
              "@kw4r3n/triad-std": [join(REPO_ROOT, "packages", "std", "src", "index.ts")],
              "@kw4r3n/triad-std/node": [join(REPO_ROOT, "packages", "std", "src", "node.d.ts")],
            },
          },
          include: ["./app.ts"],
        },
        null,
        2,
      ),
      "utf8",
    );

    writeFileSync(
      join(dir, "app.ts"),
      `import { type Capability, type Js, Result } from "@kw4r3n/triad-core";
import {
  FakeClock,
  FakeFs,
  FakeProc,
  Json,
  MemoryLog,
  SeededRandom,
  Utf8,
  createFakeStd,
  type Clock,
  type DirEntry,
  type FileStat,
  type Fs,
  type FsEntryKind,
  type IoError,
  type JsonError,
  type Log,
  type Proc,
  type ProcOptions,
  type ProcOutput,
  type Random,
} from "@kw4r3n/triad-std";
import {
  createNodeClock,
  createNodeFs,
  createNodeLog,
  createNodeProc,
  createNodeRandom,
  createNodeStd,
  type NodeStdCaps,
} from "@kw4r3n/triad-std/node";

export function useStd(caps: NodeStdCaps, js: Js): Promise<Result<ProcOutput, IoError>> {
  const capCheck: Capability = caps.fs;
  void capCheck;
  const kind: FsEntryKind = "file";
  const stRes: Result<FileStat, IoError> = caps.fs.stat("/tmp/a");
  if (stRes.kind === "ok") {
    const size: bigint = stRes.value.size;
    void size;
  }
  const dirRes: Result<DirEntry[], IoError> = caps.fs.readDir("/tmp");
  if (dirRes.kind === "ok") {
    const first: DirEntry | undefined = dirRes.value[0];
    void first;
  }
  const parsed: Result<unknown, JsonError> = Json.parse("{}");
  const str: Result<string, JsonError> = Json.stringify({ kind, ok: parsed.kind === "ok" }, 2);
  caps.log.info(str.kind === "ok" ? str.value : str.error.message);

  const fs2: Fs = createNodeFs(js);
  const proc2: Proc = createNodeProc(js, ["--x"]);
  const clock2: Clock = createNodeClock(js);
  const rand2: Random = createNodeRandom(js);
  const log2: Log = createNodeLog(js);
  const std2: NodeStdCaps = createNodeStd({ js, args: proc2.args() });
  void fs2;
  void clock2;
  void rand2;
  void log2;
  void std2;

  const fakes = createFakeStd();
  const fakeFs: Fs = new FakeFs();
  const fakeProc: Proc = new FakeProc();
  const fakeClock: Clock = new FakeClock(0);
  const fakeRand: Random = new SeededRandom(1);
  const fakeLog: Log = new MemoryLog();
  void fakes;
  void fakeFs;
  void fakeProc;
  void fakeClock;
  void fakeRand;
  void fakeLog;

  const opts: ProcOptions = { timeoutMs: 100 };
  return caps.proc.run("echo", ["hi"], opts);
}
`,
      "utf8",
    );

    const tscBin = join(REPO_ROOT, "node_modules", "typescript", "bin", "tsc");
    for (const cfg of ["tsconfig.json", "tsconfig.bundler.json"]) {
      const res = spawnSync(
        process.execPath,
        [tscBin, "-p", join(dir, cfg), "--noEmit"],
        { encoding: "utf8" },
      );
      if (res.status !== 0) {
        throw new Error(
          `tsc --noEmit (${cfg}) failed (status=${res.status}):\n${res.stdout}\n${res.stderr}`,
        );
      }
      expect(res.status).toBe(0);
    }
  });
});
