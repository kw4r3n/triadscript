import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Trap, type Capability, type Js } from "@kw4r3n/triad-core";
import { createHostJs } from "@kw4r3n/triad-core/internal";
import {
  FakeClock,
  FakeCompress,
  FakeFs,
  FakeHash,
  FakeNet,
  FakeProc,
  Json,
  MemoryLog,
  SeededRandom,
  Utf8,
  WalkKind,
  createFakeStd,
  type Clock,
  type Compress,
  type Fs,
  type FsEntryKind,
  type Hash,
  type Log,
  type Proc,
  type Random,
  type WalkColumns,
  type WalkEntry,
  type WalkError,
  type WalkOptions,
} from "@kw4r3n/triad-std";
import {
  createNodeClock,
  createNodeCompress,
  createNodeFs,
  createNodeHash,
  createNodeLog,
  createNodeProc,
  createNodeRandom,
  createNodeStd,
  type NodeStdCaps,
} from "@kw4r3n/triad-std/node";
import {
  WALK_ADDON_C_SOURCE,
  resetNativeWalkAddonCacheForTest,
} from "../src/walk-native.ts";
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

  test("Utf8 encodes and decodes ASCII, multi-byte UTF-8, BOM, empty, and invalid sequences cleanly", () => {
    expect(Utf8.decode(new Uint8Array(0))).toBe("");
    expect(Utf8.decodeStrict(new Uint8Array(0))).toBe("");
    const bom = new Uint8Array([0xef, 0xbb, 0xbf, 0x41]);
    expect(Utf8.decode(bom)).toBe("\uFEFF" + "A");
    expect(Utf8.decodeStrict(bom)).toBe("\uFEFF" + "A");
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
      expectTrapT003(() => createNodeHash(fakeJs));
      expectTrapT003(() => createNodeCompress(fakeJs));
      expectTrapT003(() => createNodeStd({ js: fakeJs }));
    }
    expectTrapT003(() => createNodeStd(null as unknown as { readonly js: Js }));
  });

  test("FakeFs supports readLink, metadata (mode/uid/gid), and walk pruning without following symlinked dirs", () => {
    const fs = new FakeFs({
      files: {
        "/etc/pacman.conf": "[options]\n",
        "/etc/gufw/gufw.cfg": "secret",
        "/usr/bin/app": "bin",
        "/var/cache/pkg/foo.pkg.tar.zst": "cached",
        "/var/tmp/junk": "tmp",
      },
      symlinks: {
        "/etc/localtime": "/usr/share/zoneinfo/Asia/Tokyo",
        "/etc/dirlink": "/etc",
      },
      metadata: {
        "/etc/gufw/gufw.cfg": { mode: 0o600, uid: 0, gid: 0 },
      },
    });

    const st = fs.stat("/etc/gufw/gufw.cfg");
    expect(st.kind).toBe("ok");
    if (st.kind === "ok") {
      expect(st.value.mode).toBe(0o600);
      expect(st.value.uid).toBe(0);
      expect(st.value.gid).toBe(0);
    }

    expect(fs.readLink("/etc/localtime")).toEqual({
      kind: "ok",
      value: "/usr/share/zoneinfo/Asia/Tokyo",
    });
    const notLink = fs.readLink("/etc/pacman.conf");
    expect(notLink.kind).toBe("err");
    if (notLink.kind === "err") expect(notLink.error.code).toBe("EINVAL");
    const missingLink = fs.readLink("/missing");
    expect(missingLink.kind).toBe("err");
    if (missingLink.kind === "err") expect(missingLink.error.code).toBe("ENOENT");

    // Walk prunes ignored subtrees, respects maxDepth, does NOT recurse into /etc/dirlink
    const walked = fs.walk("/", {
      ignore: ["/var/cache", "/var/cache/*", "/var/tmp*", "/**/junk"],
      includeStat: true,
      readLinks: true,
      sort: true,
    });
    expect(walked.kind).toBe("ok");
    if (walked.kind === "ok") {
      const paths = walked.value.map((e) => e.path);
      expect(paths).toContain("/etc/pacman.conf");
      expect(paths).toContain("/etc/localtime");
      expect(paths).toContain("/etc/dirlink");
      expect(paths).not.toContain("/var/cache");
      expect(paths).not.toContain("/var/cache/pkg/foo.pkg.tar.zst");
      expect(paths).not.toContain("/var/tmp/junk");
      const linkEntry = walked.value.find((e) => e.path === "/etc/localtime");
      expect(linkEntry?.linkTarget).toBe("/usr/share/zoneinfo/Asia/Tokyo");
      const gufwEntry = walked.value.find((e) => e.path === "/etc/gufw/gufw.cfg");
      expect(gufwEntry?.stat?.mode).toBe(0o600);
    }

    const depth0 = fs.walk("/etc", { maxDepth: 0, sort: true });
    expect(depth0.kind).toBe("ok");
    if (depth0.kind === "ok") {
      expect(depth0.value.every((e) => !e.path.slice("/etc/".length).includes("/"))).toBe(true);
    }

    expect(fs.walk("/etc/pacman.conf")).toEqual({
      kind: "err",
      error: expect.objectContaining({ code: "ENOTDIR" }),
    });
    expect(fs.walk("/", { maxDepth: -1 })).toEqual({
      kind: "err",
      error: expect.objectContaining({ code: "EINVAL" }),
    });

    const lockedFake = new FakeFs({
      files: {
        "/etc/ok.txt": "ok",
        "/etc/secret.d/hidden.txt": "secret",
        "/etc/private.key": "key",
      },
      unreadable: ["/etc/secret.d", "/etc/private.key"],
    });
    const fakeErrs: WalkError[] = [];
    const skipRes = lockedFake.walk("/etc", {
      sort: true,
      onError(err) {
        fakeErrs.push(err);
      },
    });
    expect(skipRes.kind).toBe("ok");
    if (skipRes.kind === "ok") {
      expect(skipRes.value.map((e) => e.path)).toEqual(["/etc/ok.txt", "/etc/secret.d"]);
    }
    expect(fakeErrs).toEqual([
      {
        path: "/etc/private.key",
        error: expect.objectContaining({ code: "EACCES" }),
      },
      {
        path: "/etc/secret.d",
        error: expect.objectContaining({ code: "EACCES" }),
      },
    ]);
    expect(lockedFake.walk("/etc", { skipErrors: false })).toEqual({
      kind: "err",
      error: expect.objectContaining({ code: "EACCES" }),
    });
    expect(lockedFake.walk("/etc/secret.d")).toEqual({
      kind: "err",
      error: expect.objectContaining({ code: "EACCES" }),
    });
  });

  test("createNodeFs exposes stat POSIX metadata, readLink, and fast walk with ignore/maxDepth/readLinks", () => {
    const dir = makeTempDir("triad-node-walk-");
    const fs = createNodeFs(createHostJs());
    mkdirSync(join(dir, "keep", "sub"), { recursive: true });
    mkdirSync(join(dir, "skip", "deep"), { recursive: true });
    writeFileSync(join(dir, "keep", "a.txt"), "hello", "utf8");
    writeFileSync(join(dir, "keep", "sub", "b.txt"), "world!", "utf8");
    writeFileSync(join(dir, "skip", "deep", "ignored.txt"), "x", "utf8");
    symlinkSync(join(dir, "keep", "a.txt"), join(dir, "keep", "a.link"));
    symlinkSync(join(dir, "keep"), join(dir, "keep", "dir.link"));

    const st = fs.stat(join(dir, "keep", "a.txt"));
    expect(st.kind).toBe("ok");
    if (st.kind === "ok") {
      expect(typeof st.value.mode).toBe("number");
      expect(typeof st.value.uid).toBe("number");
      expect(typeof st.value.gid).toBe("number");
    }

    expect(fs.readLink(join(dir, "keep", "a.link"))).toEqual({
      kind: "ok",
      value: join(dir, "keep", "a.txt"),
    });
    const badReadLink = fs.readLink(join(dir, "keep", "a.txt"));
    expect(badReadLink.kind).toBe("err");
    if (badReadLink.kind === "err") expect(badReadLink.error.code).toBe("EINVAL");

    const normDir = dir.replaceAll("\\", "/");
    const walkRes = fs.walk(dir, {
      ignore: [`${normDir}/skip`, `${normDir}/**/*.skip`],
      includeStat: true,
      readLinks: true,
      sort: true,
    });
    expect(walkRes.kind).toBe("ok");
    if (walkRes.kind === "ok") {
      const relPaths = walkRes.value.map((e) => e.path.replaceAll("\\", "/").slice(normDir.length));
      expect(relPaths).toEqual([
        "/keep",
        "/keep/a.link",
        "/keep/a.txt",
        "/keep/dir.link",
        "/keep/sub",
        "/keep/sub/b.txt",
      ]);
      const dirLink = walkRes.value.find((e) => e.name === "dir.link");
      expect(dirLink?.kind).toBe("symlink");
      expect(dirLink?.linkTarget).toBe(join(dir, "keep"));
      const bFile = walkRes.value.find((e) => e.name === "b.txt");
      expect(bFile?.stat?.size).toBe(6n);
      expect(typeof bFile?.stat?.mode).toBe("number");
    }

    // root passed via symlink follows root itself but never child symlinks; depth=0 stops after direct children
    const shallow = fs.walk(join(dir, "keep", "dir.link"), { maxDepth: 0, sort: true });
    expect(shallow.kind).toBe("ok");
    if (shallow.kind === "ok") {
      expect(shallow.value.map((e) => e.name)).toEqual(["a.link", "a.txt", "dir.link", "sub"]);
    }
    expect(fs.walk(join(dir, "keep", "a.txt")).kind).toBe("err");
  });

  test("createNodeFs walk native backend matches JS fallback across globs, depths, links, stats, and errors", async () => {
    const dir = makeTempDir("triad-node-walk-parity-");
    const fs = createNodeFs(createHostJs());
    mkdirSync(join(dir, "keep", "sub", "deep"), { recursive: true });
    mkdirSync(join(dir, "keep", "__pycache__"), { recursive: true });
    mkdirSync(join(dir, "skipdir", "inner"), { recursive: true });
    mkdirSync(join(dir, "a", "mid", "nested"), { recursive: true });
    writeFileSync(join(dir, ".dotfile"), "d", "utf8");
    writeFileSync(join(dir, "a1c.txt"), "q1", "utf8");
    writeFileSync(join(dir, "abbc.txt"), "noq", "utf8");
    writeFileSync(join(dir, "keep", "hello 世界.txt"), "utf8-content", "utf8");
    writeFileSync(join(dir, "keep", "drop.bak"), "bak", "utf8");
    writeFileSync(join(dir, "keep", "sub", "nested.bak"), "bak2", "utf8");
    writeFileSync(join(dir, "keep", "sub", "deep", "ok.txt"), "deep", "utf8");
    writeFileSync(join(dir, "keep", "__pycache__", "mod.pyc"), "pyc", "utf8");
    writeFileSync(join(dir, "skipdir", "inner", "ignored.txt"), "ign", "utf8");
    writeFileSync(join(dir, "a", "mid", "nested", "gone.txt"), "mid", "utf8");
    symlinkSync(join(dir, "keep", "hello 世界.txt"), join(dir, "keep", "utf8.link"));
    symlinkSync("/nonexistent/triad-dangling-target", join(dir, "keep", "broken.link"));

    const lockedDir = join(dir, "locked");
    mkdirSync(lockedDir);
    writeFileSync(join(lockedDir, "secret.txt"), "s", "utf8");
    const testUnreadable = process.platform !== "win32" && typeof process.getuid === "function" && process.getuid() !== 0;
    if (testUnreadable) {
      chmodSync(lockedDir, 0o000);
    }

    const normDir = dir.replaceAll("\\", "/");
    const patterns = [
      `${normDir}/skipdir/**`,
      `${normDir}/skipdir`,
      "**/__pycache__",
      "**/__pycache__/**",
      "**/mid/**",
      `${normDir}/**/*.bak`,
      `${normDir}/a?c.txt`,
    ];
    const prevEnv = process.env.TRIAD_STD_NATIVE_WALK;
    try {
      const optionCases: readonly Omit<WalkOptions, "onError">[] = [
        { ignore: patterns, includeStat: false, readLinks: false, sort: true },
        { ignore: patterns, includeStat: true, readLinks: true, sort: true },
        { ignore: patterns, includeStat: true, readLinks: false, maxDepth: 1, sort: true },
        { ignore: patterns, includeStat: false, readLinks: true, maxDepth: 0, sort: true },
      ];

      for (const opts of optionCases) {
        delete process.env.TRIAD_STD_NATIVE_WALK;
        const nativeErrs: WalkError[] = [];
        const nativeRes = fs.walk(dir, {
          ...opts,
          onError(err) {
            nativeErrs.push(err);
          },
        });

        process.env.TRIAD_STD_NATIVE_WALK = "0";
        const jsErrs: WalkError[] = [];
        const jsRes = fs.walk(dir, {
          ...opts,
          onError(err) {
            jsErrs.push(err);
          },
        });

        expect(nativeRes).toEqual(jsRes);
        nativeErrs.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
        jsErrs.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
        expect(nativeErrs.map((e) => ({ path: e.path, code: e.error.code }))).toEqual(
          jsErrs.map((e) => ({ path: e.path, code: e.error.code })),
        );

        if (opts.maxDepth === undefined && nativeRes.kind === "ok") {
          const rels = nativeRes.value.map((e) => e.path.replaceAll("\\", "/").slice(normDir.length));
          expect(rels).toContain("/.dotfile");
          expect(rels).toContain("/abbc.txt");
          expect(rels).toContain("/keep/hello 世界.txt");
          expect(rels).toContain("/keep/utf8.link");
          expect(rels).toContain("/keep/broken.link");
          expect(rels).toContain("/a/mid");
          expect(rels).not.toContain("/a/mid/nested");
          expect(rels).not.toContain("/a1c.txt");
          expect(rels).not.toContain("/keep/drop.bak");
          expect(rels).not.toContain("/keep/sub/nested.bak");
          expect(rels).not.toContain("/keep/__pycache__");
          expect(rels).not.toContain("/skipdir");
          if (testUnreadable) {
            expect(nativeErrs).toEqual([
              { path: lockedDir, error: expect.objectContaining({ code: "EACCES" }) },
            ]);
          }
        }
      }

      if (testUnreadable) {
        delete process.env.TRIAD_STD_NATIVE_WALK;
        const nativeAbort = fs.walk(dir, { skipErrors: false });
        process.env.TRIAD_STD_NATIVE_WALK = "0";
        const jsAbort = fs.walk(dir, { skipErrors: false });
        expect(nativeAbort.kind).toBe("err");
        expect(jsAbort.kind).toBe("err");
        if (nativeAbort.kind === "err" && jsAbort.kind === "err") {
          expect(nativeAbort.error.code).toBe("EACCES");
          expect(jsAbort.error.code).toBe("EACCES");
        }
      }

      // Verify walkAsync parity with walk (both native async worker and JS fallback) and concurrent event-loop overlap.
      delete process.env.TRIAD_STD_NATIVE_WALK;
      const syncBaseline = fs.walk(dir, {
        ignore: patterns,
        includeStat: true,
        readLinks: true,
        sort: true,
      });
      let timerTicks = 0;
      const asyncErrs: WalkError[] = [];
      const [asyncNativeRes] = await Promise.all([
        fs.walkAsync(dir, {
          ignore: patterns,
          includeStat: true,
          readLinks: true,
          sort: true,
          onError(err) {
            asyncErrs.push(err);
          },
        }),
        Promise.resolve().then(() => {
          timerTicks += 1;
        }),
      ]);
      expect(timerTicks).toBe(1);
      expect(asyncNativeRes).toEqual(syncBaseline);
      if (testUnreadable) {
        expect(asyncErrs.map((e) => ({ path: e.path, code: e.error.code }))).toEqual([
          { path: lockedDir, code: "EACCES" },
        ]);
      }

      process.env.TRIAD_STD_NATIVE_WALK = "0";
      const asyncJsRes = await fs.walkAsync(dir, {
        ignore: patterns,
        includeStat: true,
        readLinks: true,
        sort: true,
      });
      expect(asyncJsRes).toEqual(syncBaseline);
      expect(await fs.walkAsync(join(dir, "keep", "a.txt"))).toEqual(
        fs.walk(join(dir, "keep", "a.txt")),
      );
      expect(await fs.walkAsync(dir, { maxDepth: -1 })).toEqual(fs.walk(dir, { maxDepth: -1 }));
      const fakeWalkFs = new FakeFs({ files: { "/a/b.txt": "hi" } });
      expect(await fakeWalkFs.walkAsync("/", { sort: true })).toEqual(
        fakeWalkFs.walk("/", { sort: true }),
      );

      // Verify walkColumns and walkColumnsAsync parity with walk (native, JS fallback, and FakeFs).
      const unpackColumns = (cols: WalkColumns): WalkEntry[] => {
        const kinds: FsEntryKind[] = ["file", "dir", "symlink", "other"];
        const out: WalkEntry[] = [];
        let pPos = 0;
        let lPos = 0;
        for (let i = 0; i < cols.count; i += 1) {
          const pEnd = cols.pathsBuf.indexOf(0, pPos);
          const path = Utf8.decode(cols.pathsBuf.subarray(pPos, pEnd));
          pPos = pEnd + 1;
          const slash = path.lastIndexOf("/");
          const name = slash >= 0 ? path.slice(slash + 1) : path;
          const kind = kinds[cols.kinds[i]!]!;
          let linkTarget: string | undefined;
          if (cols.linkFlags !== undefined && cols.linksBuf !== undefined && cols.linkFlags[i] === 1) {
            const lEnd = cols.linksBuf.indexOf(0, lPos);
            linkTarget = Utf8.decode(cols.linksBuf.subarray(lPos, lEnd));
            lPos = lEnd + 1;
          }
          const stat =
            cols.sizes !== undefined && cols.mtimesMs !== undefined && cols.metas !== undefined
              ? {
                  kind,
                  size: cols.sizes[i]!,
                  mtimeMs: cols.mtimesMs[i]!,
                  mode: cols.metas[i * 3]!,
                  uid: cols.metas[i * 3 + 1]!,
                  gid: cols.metas[i * 3 + 2]!,
                }
              : undefined;
          out.push({
            path,
            name,
            kind,
            ...(stat !== undefined ? { stat } : {}),
            ...(linkTarget !== undefined ? { linkTarget } : {}),
          });
        }
        return out;
      };

      const sortUnpacked = (arr: WalkEntry[]): WalkEntry[] =>
        arr.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

      delete process.env.TRIAD_STD_NATIVE_WALK;
      const colErrs: WalkError[] = [];
      const colSyncRes = fs.walkColumns(dir, {
        ignore: patterns,
        includeStat: true,
        readLinks: true,
        onError(err) {
          colErrs.push(err);
        },
      });
      expect(colSyncRes.kind).toBe("ok");
      if (colSyncRes.kind === "ok" && syncBaseline.kind === "ok") {
        expect(sortUnpacked(unpackColumns(colSyncRes.value))).toEqual(syncBaseline.value);
      }
      if (testUnreadable) {
        expect(colErrs.map((e) => ({ path: e.path, code: e.error.code }))).toEqual([
          { path: lockedDir, code: "EACCES" },
        ]);
      }

      const colAsyncNative = await fs.walkColumnsAsync(dir, {
        ignore: patterns,
        includeStat: true,
        readLinks: true,
        sort: true,
      });
      expect(colAsyncNative.kind).toBe("ok");
      if (colAsyncNative.kind === "ok" && syncBaseline.kind === "ok") {
        expect(unpackColumns(colAsyncNative.value)).toEqual(syncBaseline.value);
      }

      process.env.TRIAD_STD_NATIVE_WALK = "0";
      const colJsRes = await fs.walkColumnsAsync(dir, {
        ignore: patterns,
        includeStat: true,
        readLinks: true,
        sort: true,
      });
      expect(colJsRes.kind).toBe("ok");
      if (colJsRes.kind === "ok" && syncBaseline.kind === "ok") {
        expect(unpackColumns(colJsRes.value)).toEqual(syncBaseline.value);
      }

      const emptyDir = join(dir, "empty-col");
      mkdirSync(emptyDir, { recursive: true });
      delete process.env.TRIAD_STD_NATIVE_WALK;
      const emptyColRes = fs.walkColumns(emptyDir, { includeStat: true, readLinks: true });
      expect(emptyColRes.kind).toBe("ok");
      if (emptyColRes.kind === "ok") {
        expect(emptyColRes.value.count).toBe(0);
        expect(emptyColRes.value.sizes?.length).toBe(0);
        expect(emptyColRes.value.linksBuf?.length).toBe(0);
      }
      expect(fs.walkColumns(join(dir, "keep", "a.txt"))).toEqual(
        fs.walk(join(dir, "keep", "a.txt")) as never,
      );
      expect(await fs.walkColumnsAsync(dir, { maxDepth: -1 })).toEqual(
        fs.walk(dir, { maxDepth: -1 }) as never,
      );

      const fakeColRes = await fakeWalkFs.walkColumnsAsync("/", { includeStat: true, readLinks: true, sort: true });
      const fakeWalkRes = fakeWalkFs.walk("/", { includeStat: true, readLinks: true, sort: true });
      expect(fakeColRes.kind).toBe("ok");
      if (fakeColRes.kind === "ok" && fakeWalkRes.kind === "ok") {
        expect(unpackColumns(fakeColRes.value)).toEqual(
          fakeWalkRes.value.map((e) => ({
            ...e,
            ...(e.stat !== undefined
              ? {
                  stat: {
                    ...e.stat,
                    mode: e.stat.mode ?? 0,
                    uid: e.stat.uid ?? 0,
                    gid: e.stat.gid ?? 0,
                  },
                }
              : {}),
          })),
        );
      }
    } finally {
      if (testUnreadable) chmodSync(lockedDir, 0o700);
      if (prevEnv === undefined) {
        delete process.env.TRIAD_STD_NATIVE_WALK;
      } else {
        process.env.TRIAD_STD_NATIVE_WALK = prevEnv;
      }
    }
  });

  test("FakeHash and createNodeHash match NIST/RFC vectors, digestFile*, and parity on multi-block input", async () => {
    const dir = makeTempDir("triad-hash-");
    const bin = new Uint8Array(70_000);
    for (let i = 0; i < bin.length; i += 1) bin[i] = (i * 31 + 7) & 0xff;
    const binPath = join(dir, "blob.bin");
    writeFileSync(binPath, bin);

    const fakeFs = new FakeFs({ files: { "/blob.bin": bin } });
    const fakeHash = new FakeHash(fakeFs);
    const nodeHash = createNodeHash(createHostJs());

    const SHA256_EMPTY = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
    const SHA256_ABC = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
    const MD5_EMPTY = "d41d8cd98f00b204e9800998ecf8427e";
    const MD5_ABC = "900150983cd24fb0d6963f7d28e17f72";

    for (const h of [fakeHash, nodeHash]) {
      expect(h.digest("sha256", "")).toBe(SHA256_EMPTY);
      expect(h.digest("sha256", "abc")).toBe(SHA256_ABC);
      expect(h.digest("md5", "")).toBe(MD5_EMPTY);
      expect(h.digest("md5", "abc")).toBe(MD5_ABC);
      expect(h.digestBytes("sha256", "abc").byteLength).toBe(32);
      expect(h.digestBytes("md5", "abc").byteLength).toBe(16);
      expect(h.digest("sha256", "世界")).toBe(h.digest("sha256", Utf8.encode("世界")));
    }

    expect(fakeHash.digestFile("sha256", "/blob.bin")).toEqual(nodeHash.digestFile("sha256", binPath));
    expect(fakeHash.digestFile("md5", "/blob.bin")).toEqual(nodeHash.digestFile("md5", binPath));
    expect(await fakeHash.digestFileAsync("sha256", "/blob.bin")).toEqual(
      await nodeHash.digestFileAsync("sha256", binPath),
    );
    expect((await nodeHash.digestFileAsync("sha256", join(dir, "missing"))).kind).toBe("err");
    expect(fakeHash.digestFile("sha256", "/missing").kind).toBe("err");
  });

  test("FakeCompress and createNodeCompress roundtrip gzip/deflate, enforce maxOutputBytes, and interoperate", async () => {
    const fakeCmp = new FakeCompress();
    const nodeCmp = createNodeCompress(createHostJs());
    const multiBlock = new Uint8Array(70_000);
    for (let i = 0; i < multiBlock.length; i += 1) multiBlock[i] = (i * 17 + 3) & 0xff;

    for (const cmp of [fakeCmp, nodeCmp]) {
      for (const sample of [new Uint8Array(0), Utf8.encode("hello 圧縮 😀"), multiBlock]) {
        const gz = cmp.gzip(sample);
        expect(gz.kind).toBe("ok");
        if (gz.kind === "ok") {
          const out = cmp.gunzip(gz.value);
          expect(out).toEqual({ kind: "ok", value: sample });
          const gzAsync = await cmp.gzipAsync(sample);
          expect(gzAsync.kind).toBe("ok");
          if (gzAsync.kind === "ok") {
            expect(await cmp.gunzipAsync(gzAsync.value)).toEqual({ kind: "ok", value: sample });
          }
        }

        const df = cmp.deflate(sample);
        expect(df.kind).toBe("ok");
        if (df.kind === "ok") {
          expect(cmp.inflate(df.value)).toEqual({ kind: "ok", value: sample });
          const dfAsync = await cmp.deflateAsync(sample);
          expect(dfAsync.kind).toBe("ok");
          if (dfAsync.kind === "ok") {
            expect(await cmp.inflateAsync(dfAsync.value)).toEqual({ kind: "ok", value: sample });
          }
        }
      }

      const bigGz = cmp.gzip(multiBlock);
      expect(bigGz.kind).toBe("ok");
      if (bigGz.kind === "ok") {
        const bombErr = cmp.gunzip(bigGz.value, { maxOutputBytes: 1024 });
        expect(bombErr.kind).toBe("err");
        if (bombErr.kind === "err") expect(bombErr.error.code).toBe("EFBIG");
      }

      const badLevel = cmp.gzip("x", { level: 99 });
      expect(badLevel.kind).toBe("err");
      if (badLevel.kind === "err") expect(badLevel.error.code).toBe("EINVAL");

      expect(cmp.gunzip(new Uint8Array([1, 2, 3])).kind).toBe("err");
      expect(cmp.inflate(new Uint8Array([1, 2, 3])).kind).toBe("err");
    }

    // Stored gzip/deflate emitted by FakeCompress must decode identically under real zlib
    const fakeGz = fakeCmp.gzip(multiBlock);
    expect(fakeGz.kind).toBe("ok");
    if (fakeGz.kind === "ok") {
      expect(nodeCmp.gunzip(fakeGz.value)).toEqual({ kind: "ok", value: multiBlock });
    }
    const fakeDf = fakeCmp.deflate(multiBlock);
    expect(fakeDf.kind).toBe("ok");
    if (fakeDf.kind === "ok") {
      expect(nodeCmp.inflate(fakeDf.value)).toEqual({ kind: "ok", value: multiBlock });
    }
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
  FakeCompress,
  FakeFs,
  FakeHash,
  FakeNet,
  FakeProc,
  Json,
  MemoryLog,
  SeededRandom,
  Utf8,
  createFakeStd,
  type Clock,
  type Compress,
  type DirEntry,
  type FileStat,
  type Fs,
  type FsEntryKind,
  type Hash,
  type IoError,
  type JsonError,
  type Log,
  type Proc,
  type ProcOptions,
  type ProcOutput,
  type Random,
  type WalkEntry,
  type WalkError,
} from "@kw4r3n/triad-std";
import {
  createNodeClock,
  createNodeCompress,
  createNodeFs,
  createNodeHash,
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

  const walkErrs: WalkError[] = [];
  const walkRes: Result<WalkEntry[], IoError> = caps.fs.walk("/tmp", {
    maxDepth: 1,
    onError(err) {
      walkErrs.push(err);
    },
  });
  const linkRes: Result<string, IoError> = caps.fs.readLink("/tmp/a");
  const digestStr: string = caps.hash.digest("sha256", "ok");
  const gzRes = caps.compress.gzip("ok");
  void walkErrs;
  void walkRes;
  void linkRes;
  void digestStr;
  void gzRes;

  const fs2: Fs = createNodeFs(js);
  const proc2: Proc = createNodeProc(js, ["--x"]);
  const clock2: Clock = createNodeClock(js);
  const rand2: Random = createNodeRandom(js);
  const log2: Log = createNodeLog(js);
  const hash2: Hash = createNodeHash(js);
  const cmp2: Compress = createNodeCompress(js);
  const std2: NodeStdCaps = createNodeStd({ js, args: proc2.args() });
  void fs2;
  void clock2;
  void rand2;
  void log2;
  void hash2;
  void cmp2;
  void std2;

  const fakes = createFakeStd();
  const fakeFs: Fs = new FakeFs();
  const fakeProc: Proc = new FakeProc();
  const fakeClock: Clock = new FakeClock(0);
  const fakeRand: Random = new SeededRandom(1);
  const fakeLog: Log = new MemoryLog();
  const fakeHash: Hash = new FakeHash(fakeFs);
  const fakeCmp: Compress = new FakeCompress();
  void fakes;
  void fakeFs;
  void fakeProc;
  void fakeClock;
  void fakeRand;
  void fakeLog;
  void fakeHash;
  void fakeCmp;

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

  test("WALK_ADDON_C_SOURCE compiles cleanly with -Wall -Wextra -Werror", () => {
    if (process.platform !== "linux" && process.platform !== "darwin") return;
    const cc = process.env.CC || "cc";
    const incDir = [
      process.env.TRIAD_NODE_INCLUDE_DIR?.trim(),
      resolve(process.execPath, "../../include/node"),
      resolve(realpathSync(process.execPath), "../../include/node"),
      "/usr/include/node",
    ].find((d): d is string => typeof d === "string" && d.length > 0 && existsSync(join(d, "node_api.h")));
    if (!incDir) return;

    const ver = spawnSync(cc, ["--version"], { encoding: "utf8" });
    if (ver.error || ver.status !== 0) return;

    const dir = makeTempDir("triad-walk-werror-");
    const cPath = join(dir, "walk.c");
    const outPath = join(dir, "walk.node");
    writeFileSync(cPath, WALK_ADDON_C_SOURCE, "utf8");
    const flags =
      process.platform === "darwin"
        ? ["-dynamiclib", "-undefined", "dynamic_lookup", "-fPIC"]
        : ["-shared", "-fPIC", "-pthread"];
    const res = spawnSync(
      cc,
      ["-std=gnu11", "-O2", "-Wall", "-Wextra", "-Werror", ...flags, `-I${incDir}`, cPath, "-o", outPath],
      { encoding: "utf8" },
    );
    expect(res.status, res.stderr).toBe(0);
  });

  test("Fs.walk/stat/FakeFs parity regressions (unreadable root, UTF-8 ?, maxDepth, trailing slash, mtimeMs, cache security)", async () => {
    const dir = makeTempDir("triad-std-parity-");
    mkdirSync(join(dir, "sub", "deep"), { recursive: true });
    writeFileSync(join(dir, "あ.txt"), "utf8-q", "utf8");
    writeFileSync(join(dir, "ab.txt"), "two-ascii", "utf8");
    writeFileSync(join(dir, "sub", "deep", "nest.txt"), "nested", "utf8");

    const fs = createNodeFs(createHostJs());
    const normDir = dir.replaceAll("\\", "/");
    const prevWalkEnv = process.env.TRIAD_STD_NATIVE_WALK;

    try {
      for (const mode of ["native", "js"] as const) {
        if (mode === "js") process.env.TRIAD_STD_NATIVE_WALK = "0";
        else delete process.env.TRIAD_STD_NATIVE_WALK;

        // UTF-8 '?' wildcard matches single multi-byte code point
        const globRes = fs.walk(dir, { ignore: [`${normDir}/?.txt`], sort: true });
        expect(globRes.kind).toBe("ok");
        if (globRes.kind === "ok") {
          const names = globRes.value.map((e) => e.name);
          expect(names).not.toContain("あ.txt");
          expect(names).toContain("ab.txt");
        }

        // maxDepth >= 2^32 does not wrap to 0 in int32
        const deepRes = await fs.walkAsync(dir, { maxDepth: 2 ** 32, sort: true });
        expect(deepRes.kind).toBe("ok");
        if (deepRes.kind === "ok") {
          expect(deepRes.value.map((e) => e.name)).toContain("nest.txt");
        }

        // Trailing slashes do not produce double slashes
        const slashRes = fs.walk(`${dir}///`, { sort: true });
        expect(slashRes.kind).toBe("ok");
        if (slashRes.kind === "ok") {
          for (const e of slashRes.value) {
            expect(e.path).not.toContain("//");
          }
        }

        // Fs.stat().mtimeMs matches Fs.walk({ includeStat: true }).stat.mtimeMs
        const statRes = fs.stat(join(dir, "ab.txt"));
        const walkStatRes = fs.walk(dir, { includeStat: true, maxDepth: 0 });
        expect(statRes.kind).toBe("ok");
        expect(walkStatRes.kind).toBe("ok");
        if (statRes.kind === "ok" && walkStatRes.kind === "ok") {
          const entry = walkStatRes.value.find((e) => e.name === "ab.txt");
          expect(entry?.stat?.mtimeMs).toBeCloseTo(statRes.value.mtimeMs, 3);
        }

        // Unreadable root directory returns EACCES even when skipErrors !== false
        if (process.platform !== "win32" && process.getuid?.() !== 0) {
          const lockedRoot = join(dir, `locked-root-${mode}`);
          mkdirSync(lockedRoot);
          writeFileSync(join(lockedRoot, "secret.txt"), "x", "utf8");
          chmodSync(lockedRoot, 0o000);
          try {
            const wSync = fs.walk(lockedRoot);
            const wAsync = await fs.walkAsync(lockedRoot);
            const cSync = fs.walkColumns(lockedRoot);
            const cAsync = await fs.walkColumnsAsync(lockedRoot);
            for (const r of [wSync, wAsync, cSync, cAsync]) {
              expect(r.kind).toBe("err");
              if (r.kind === "err") expect(r.error.code).toBe("EACCES");
            }
          } finally {
            chmodSync(lockedRoot, 0o755);
          }
        }
      }
    } finally {
      if (prevWalkEnv === undefined) delete process.env.TRIAD_STD_NATIVE_WALK;
      else process.env.TRIAD_STD_NATIVE_WALK = prevWalkEnv;
    }

    // FakeFs UTF-8 '?' wildcard and UTF-8 symlink size parity
    const fakeFs = new FakeFs({
      files: { "/w/あ.txt": "1", "/w/ab.txt": "2" },
      symlinks: { "/w/l": "あ/い" },
    });
    const fakeWalk = fakeFs.walk("/w", { ignore: ["/w/?.txt"], sort: true });
    expect(fakeWalk.kind).toBe("ok");
    if (fakeWalk.kind === "ok") {
      expect(fakeWalk.value.map((e) => e.name)).not.toContain("あ.txt");
      expect(fakeWalk.value.map((e) => e.name)).toContain("ab.txt");
    }
    const fakeSym = fakeFs.stat("/w/l");
    expect(fakeSym.kind).toBe("ok");
    if (fakeSym.kind === "ok") {
      expect(fakeSym.value.size).toBe(BigInt(Utf8.encode("あ/い").byteLength));
    }

    // Native walk cache directory security + corrupt .node recovery (POSIX)
    if (process.platform === "linux" || process.platform === "darwin") {
      const prevCacheEnv = process.env.TRIAD_STD_CACHE_DIR;
      try {
        // 1. Symlink or non-0700 cache dir must be rejected (no .node written there)
        const targetDir = join(dir, "sym-target");
        mkdirSync(targetDir, { mode: 0o700 });
        const symCache = join(dir, "sym-cache");
        symlinkSync(targetDir, symCache);
        process.env.TRIAD_STD_CACHE_DIR = symCache;
        resetNativeWalkAddonCacheForTest();
        expect(fs.walk(dir).kind).toBe("ok");
        expect(readdirSync(targetDir)).toEqual([]);

        const looseCache = join(dir, "loose-cache");
        mkdirSync(looseCache, { mode: 0o755 });
        chmodSync(looseCache, 0o755);
        process.env.TRIAD_STD_CACHE_DIR = looseCache;
        resetNativeWalkAddonCacheForTest();
        expect(fs.walk(dir).kind).toBe("ok");
        expect(readdirSync(looseCache)).toEqual([]);

        // 2. Corrupt cached .node recovers by removing and recompiling
        const priv1 = join(dir, "priv-cache-1");
        mkdirSync(priv1, { mode: 0o700 });
        process.env.TRIAD_STD_CACHE_DIR = priv1;
        resetNativeWalkAddonCacheForTest();
        expect(fs.walk(dir).kind).toBe("ok");
        const nodeFile = readdirSync(priv1).find((f) => f.endsWith(".node"));
        if (nodeFile) {
          const priv2 = join(dir, "priv-cache-2");
          mkdirSync(priv2, { mode: 0o700 });
          const corruptPath = join(priv2, nodeFile);
          writeFileSync(corruptPath, "corrupt-node-binary", "utf8");
          process.env.TRIAD_STD_CACHE_DIR = priv2;
          resetNativeWalkAddonCacheForTest();
          expect(fs.walk(dir).kind).toBe("ok");
          expect(statSync(corruptPath).size).toBeGreaterThan(1024);
        }
      } finally {
        if (prevCacheEnv === undefined) delete process.env.TRIAD_STD_CACHE_DIR;
        else process.env.TRIAD_STD_CACHE_DIR = prevCacheEnv;
        resetNativeWalkAddonCacheForTest();
      }
    }
  });

  test("Compress maxOutputBytes: 0 and > MAX_SAFE_INTEGER parity across FakeCompress and createNodeCompress", async () => {
    const nodeCmp = createNodeCompress(createHostJs());
    const fakeCmp = new FakeCompress();
    for (const cmp of [nodeCmp, fakeCmp]) {
      const emptyGz = cmp.gzip("");
      const nonEmptyGz = cmp.gzip("hello");
      const emptyDef = cmp.deflate("");
      const nonEmptyDef = cmp.deflate("hello");
      expect(emptyGz.kind).toBe("ok");
      expect(nonEmptyGz.kind).toBe("ok");
      expect(emptyDef.kind).toBe("ok");
      expect(nonEmptyDef.kind).toBe("ok");
      if (
        emptyGz.kind === "ok" &&
        nonEmptyGz.kind === "ok" &&
        emptyDef.kind === "ok" &&
        nonEmptyDef.kind === "ok"
      ) {
        expect(cmp.gunzip(emptyGz.value, { maxOutputBytes: 0 })).toEqual({
          kind: "ok",
          value: new Uint8Array(0),
        });
        expect(await cmp.gunzipAsync(emptyGz.value, { maxOutputBytes: 0 })).toEqual({
          kind: "ok",
          value: new Uint8Array(0),
        });
        expect(cmp.inflate(emptyDef.value, { maxOutputBytes: 0 })).toEqual({
          kind: "ok",
          value: new Uint8Array(0),
        });
        expect(await cmp.inflateAsync(emptyDef.value, { maxOutputBytes: 0 })).toEqual({
          kind: "ok",
          value: new Uint8Array(0),
        });

        for (const res of [
          cmp.gunzip(nonEmptyGz.value, { maxOutputBytes: 0 }),
          await cmp.gunzipAsync(nonEmptyGz.value, { maxOutputBytes: 0 }),
          cmp.inflate(nonEmptyDef.value, { maxOutputBytes: 0 }),
          await cmp.inflateAsync(nonEmptyDef.value, { maxOutputBytes: 0 }),
        ]) {
          expect(res.kind).toBe("err");
          if (res.kind === "err") expect(res.error.code).toBe("EFBIG");
        }

        const tooBig = cmp.gunzip(emptyGz.value, { maxOutputBytes: Number.MAX_SAFE_INTEGER + 1 });
        expect(tooBig.kind).toBe("err");
        if (tooBig.kind === "err") expect(tooBig.error.code).toBe("EINVAL");
      }
    }
  });

  test("Fs.walk/walkColumns C-sort UTF-16 parity, Utf8.encode TextEncoder fast path parity, and Fs.readBytes", async () => {
    const dir = makeTempDir("triad-std-perf-");
    mkdirSync(join(dir, "sub"), { recursive: true });
    const emojiFile = "😀.txt";
    const fullwidthFile = "！.txt";
    writeFileSync(join(dir, emojiFile), "emoji-data", "utf8");
    writeFileSync(join(dir, fullwidthFile), "fw-data-1234", "utf8");
    writeFileSync(join(dir, "sub", "alpha.txt"), "a", "utf8");
    symlinkSync(join(dir, emojiFile), join(dir, "sub", "z.link"));

    const fs = createNodeFs(createHostJs());
    const prevWalkEnv = process.env.TRIAD_STD_NATIVE_WALK;
    const decodeNullStrings = (buf: Uint8Array, count: number): string[] => {
      if (count === 0) return [];
      return Utf8.decode(buf).split("\0", count);
    };

    try {
      const results: Record<"native" | "js", { paths: string[]; sizes: bigint[]; linkTargets: (string | undefined)[] }> = {
        native: { paths: [], sizes: [], linkTargets: [] },
        js: { paths: [], sizes: [], linkTargets: [] },
      };
      for (const mode of ["native", "js"] as const) {
        if (mode === "js") process.env.TRIAD_STD_NATIVE_WALK = "0";
        else delete process.env.TRIAD_STD_NATIVE_WALK;

        const wSync = fs.walk(dir, { includeStat: true, readLinks: true, sort: true });
        const wAsync = await fs.walkAsync(dir, { includeStat: true, readLinks: true, sort: true });
        const cSync = fs.walkColumns(dir, { includeStat: true, readLinks: true, sort: true });
        const cAsync = await fs.walkColumnsAsync(dir, { includeStat: true, readLinks: true, sort: true });
        expect(wSync.kind).toBe("ok");
        expect(wAsync.kind).toBe("ok");
        expect(cSync.kind).toBe("ok");
        expect(cAsync.kind).toBe("ok");
        if (wSync.kind === "ok" && wAsync.kind === "ok" && cSync.kind === "ok" && cAsync.kind === "ok") {
          const paths = wSync.value.map((e) => e.path);
          expect(wAsync.value.map((e) => e.path)).toEqual(paths);
          expect(decodeNullStrings(cSync.value.pathsBuf, cSync.value.count)).toEqual(paths);
          expect(decodeNullStrings(cAsync.value.pathsBuf, cAsync.value.count)).toEqual(paths);

          // UTF-16 code unit order puts U+1F600 (0xD83D) before U+FF01 (0xFF01)
          const idxEmoji = paths.findIndex((p) => p.endsWith(`/${emojiFile}`));
          const idxFw = paths.findIndex((p) => p.endsWith(`/${fullwidthFile}`));
          expect(idxEmoji).toBeGreaterThanOrEqual(0);
          expect(idxFw).toBeGreaterThan(idxEmoji);

          // Verify stat & link columns remain aligned after C qsort + scatter
          const colSizes = Array.from(cSync.value.sizes ?? []);
          expect(colSizes).toEqual(wSync.value.map((e) => e.stat?.size));
          expect(Array.from(cAsync.value.sizes ?? [])).toEqual(colSizes);
          const colLinks = decodeNullStrings(cSync.value.linksBuf ?? new Uint8Array(0), cSync.value.linkCount);
          const expectedLinks = wSync.value.filter((e) => e.linkTarget !== undefined).map((e) => e.linkTarget!);
          expect(colLinks).toEqual(expectedLinks);
          expect(decodeNullStrings(cAsync.value.linksBuf ?? new Uint8Array(0), cAsync.value.linkCount)).toEqual(expectedLinks);

          results[mode] = {
            paths,
            sizes: colSizes,
            linkTargets: wSync.value.map((e) => e.linkTarget),
          };
        }
      }
      expect(results.native).toEqual(results.js);

      // FakeFs sorted order agrees with Node/native UTF-16 order
      const fake = new FakeFs({
        files: {
          [`/r/${emojiFile}`]: "emoji-data",
          [`/r/${fullwidthFile}`]: "fw-data-1234",
          "/r/sub/alpha.txt": "a",
        },
        symlinks: { "/r/sub/z.link": `/r/${emojiFile}` },
      });
      const fakeWalk = fake.walk("/r", { sort: true });
      expect(fakeWalk.kind).toBe("ok");
      if (fakeWalk.kind === "ok") {
        expect(fakeWalk.value.map((e) => e.path.slice(2))).toEqual(
          results.native.paths.map((p) => p.slice(dir.length)),
        );
      }
    } finally {
      if (prevWalkEnv === undefined) delete process.env.TRIAD_STD_NATIVE_WALK;
      else process.env.TRIAD_STD_NATIVE_WALK = prevWalkEnv;
    }

    // Fs.readBytes returns exact bytes
    const rb = fs.readBytes(join(dir, fullwidthFile));
    expect(rb.kind).toBe("ok");
    if (rb.kind === "ok") {
      expect(Utf8.decode(rb.value)).toBe("fw-data-1234");
    }

    // Utf8.encode parity: TextEncoder fast path (>=256) vs pure-JS fallback
    const origTextEncoder = globalThis.TextEncoder;
    const samples = [
      "hello",
      "a".repeat(300),
      "あいう😀".repeat(80),
      `${"x".repeat(260)}\ud800${"y".repeat(20)}`,
    ];
    for (const s of samples) {
      const fast = Utf8.encode(s);
      Object.defineProperty(globalThis, "TextEncoder", { value: undefined, configurable: true });
      try {
        const fallback = Utf8.encode(s);
        expect(fast).toEqual(fallback);
      } finally {
        Object.defineProperty(globalThis, "TextEncoder", { value: origTextEncoder, configurable: true });
      }
    }
  });

  test("Audit regressions (#4, #14): astral walk UTF-16 order, FakeNet 500 on throw, and reserved gzip FLG rejection", async () => {
    const cmp = createNodeCompress(createHostJs());
    const okGz = cmp.gzip(new Uint8Array([1, 2, 3, 4]));
    expect(okGz.kind).toBe("ok");
    if (okGz.kind === "ok") {
      const badGz = new Uint8Array(okGz.value);
      badGz[3] = (badGz[3] ?? 0) | 0x20;
      const res = cmp.gunzip(badGz);
      expect(res.kind).toBe("err");
    }

    const net = new FakeNet();
    const srvRes = await net.serve({ port: 0 }, () => {
      throw new Error("handler boom");
    });
    expect(srvRes.kind).toBe("ok");
    if (srvRes.kind === "ok") {
      try {
        const resp = await net.fetch(srvRes.value.url);
        expect(resp.kind).toBe("ok");
        if (resp.kind === "ok") expect(resp.value.status).toBe(500);
      } finally {
        await srvRes.value.close();
      }
    }

    const dir = mkdtempSync(join(tmpdir(), "triad-std-utf16-"));
    const prevWalkEnv = process.env.TRIAD_STD_NATIVE_WALK;
    try {
      const astralName = "\u{10000}.txt";
      const bmpName = "\uFF00.txt";
      writeFileSync(join(dir, astralName), "a");
      writeFileSync(join(dir, bmpName), "b");

      const fake = new FakeFs({ files: { [`/r/${astralName}`]: "a", [`/r/${bmpName}`]: "b" } });
      const fakeOrder = fake.walk("/r", { sort: true });
      expect(fakeOrder.kind).toBe("ok");
      if (fakeOrder.kind === "ok") {
        expect(fakeOrder.value.map((e) => e.path)).toEqual([`/r/${astralName}`, `/r/${bmpName}`]);
      }

      const fs = createNodeFs(createHostJs());
      process.env.TRIAD_STD_NATIVE_WALK = "0";
      const jsOrder = fs.walk(dir, { sort: true });
      expect(jsOrder.kind).toBe("ok");
      if (jsOrder.kind === "ok") {
        expect(jsOrder.value.map((e) => e.path.slice(dir.length))).toEqual([`/${astralName}`, `/${bmpName}`]);
      }

      process.env.TRIAD_STD_NATIVE_WALK = "1";
      const natOrder = fs.walk(dir, { sort: true });
      expect(natOrder.kind).toBe("ok");
      if (natOrder.kind === "ok") {
        expect(natOrder.value.map((e) => e.path.slice(dir.length))).toEqual([`/${astralName}`, `/${bmpName}`]);
      }
    } finally {
      if (prevWalkEnv === undefined) delete process.env.TRIAD_STD_NATIVE_WALK;
      else process.env.TRIAD_STD_NATIVE_WALK = prevWalkEnv;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
