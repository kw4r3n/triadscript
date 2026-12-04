import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { afterAll, describe, expect, test } from "vitest";
import {
  BUNDLED_STD_ENTRY,
  buildProject,
  checkFile,
  listBundledTriadTypePaths,
  proveFile,
  resolveExternalPackageEntry,
  runTestFile,
  shutdownSmt,
} from "../src/index.ts";
import {
  CLI_PATH,
  REPO_ROOT,
  TSC_BIN,
  parseNdjson,
  useSharedTsSession,
  writeStrictConfig,
} from "./helpers.ts";

const CORE_ENTRY = resolve(REPO_ROOT, "packages/core/src/index.ts");
const STD_NATIVE_ENTRY = resolve(REPO_ROOT, "packages/std/src/native.ts");
const { getSession, makeTempDir } = useSharedTsSession("triad-5c-std-native-");

const normOut = (s: unknown): string => String(s ?? "").replace(/\r\n/g, "\n");

function writeStdNativeConfig(dir: string): string {
  return writeStrictConfig(dir, {
    module: "ESNext",
    moduleResolution: "Bundler",
    paths: {
      "@kw4r3n/triad-core": [CORE_ENTRY],
      "@kw4r3n/triad-std/native": [STD_NATIVE_ENTRY],
    },
  });
}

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

afterAll(async () => {
  await shutdownSmt();
});

describe("Phase 2: @kw4r3n/triad-std/native", () => {
  test("packages/std/src/native.ts itself passes triad check and proves all safe rt/owned helpers", async () => {
    const cfgDir = makeTempDir("triad-5c-std-self-");
    const cfg = writeStrictConfig(cfgDir, {
      module: "ESNext",
      moduleResolution: "Bundler",
      paths: { "@kw4r3n/triad-core": [CORE_ENTRY] },
    });
    writeFileSync(
      cfg,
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
            noEmit: true,
            types: [],
            paths: { "@kw4r3n/triad-core": [CORE_ENTRY] },
          },
          include: [STD_NATIVE_ENTRY],
        },
        null,
        2,
      ),
      "utf8",
    );

    const chk = checkFile(STD_NATIVE_ENTRY, { session: getSession(), tsconfigPath: cfg });
    expect(chk.diagnostics).toEqual([]);

    const proved = await proveFile(STD_NATIVE_ENTRY, {
      session: getSession(),
      tsconfigPath: cfg,
      cache: false,
    });
    expect(proved.diagnostics).toEqual([]);
    expect(proved.summary.failed).toBe(0);
    expect(proved.summary.unknown).toBe(0);
    expect(proved.summary.timeout).toBe(0);
    expect(proved.summary.proved).toBeGreaterThan(0);
  }, 30_000);

  test("bundled subpath resolution + stock tsc + Wasm E4009 rejection + pure C unit tests", async () => {
    const soloDir = makeTempDir("triad-5c-std-solo-");
    const bundledPaths = listBundledTriadTypePaths(soloDir);
    expect(bundledPaths["@kw4r3n/triad-std/native"]).toEqual([
      join(dirname(BUNDLED_STD_ENTRY), "native.ts"),
    ]);
    expect(resolveExternalPackageEntry("@kw4r3n/triad-std/native", soloDir, "runtime")).toBe(
      join(dirname(BUNDLED_STD_ENTRY), "native.ts"),
    );

    const projDir = makeTempDir("triad-5c-std-unit-");
    const cfgPath = writeStdNativeConfig(projDir);
    const unitFile = join(projDir, "std_native_unit.ts");
    writeFileSync(
      unitFile,
      `import {
  Result, Vec, bytes, i32, i64, test, u32, u8, usize,
  type Alloc, type Ffi, type i32 as I32, type i64 as I64, type u8 as U8,
} from "@kw4r3n/triad-core";
import {
  argRange,
  argsCount,
  bytesEqual,
  bytesStartsWith,
  fileExists,
  getCwd,
  getEnv,
  isDirectory,
  joinPath,
  mkdirAll,
  monotonicNowMs,
  monotonicNowNs,
  pushNulArg,
  readFile,
  removeFile,
  sleepMs,
  wallTimeMs,
  writeFile,
  writeFileAtomic,
} from "@kw4r3n/triad-std/native";

function testHelpers(alloc: Alloc): I32 {
  "use owned";
  if (!bytesEqual(bytes("abc"), bytes("abc"))) return i32(-1);
  if (bytesEqual(bytes("abc"), bytes("abd"))) return i32(-2);
  if (!bytesStartsWith(bytes("--mode=fast"), bytes("--mode="))) return i32(-3);
  if (bytesStartsWith(bytes("--m"), bytes("--mode="))) return i32(-4);

  const packed = Vec.create<U8>(alloc, usize(32));
  pushNulArg(packed, bytes("first"));
  pushNulArg(packed, bytes("second arg"));
  pushNulArg(packed, bytes("日本語"));
  if (argsCount(packed) !== usize(3)) return i32(-5);
  const r1 = argRange(packed, usize(1));
  if (r1 === undefined) return i32(-6);
  if (!bytesEqual(packed.borrowSlice(r1.start, r1.end), bytes("second arg"))) return i32(-7);
  if (argRange(packed, usize(3)) !== undefined) return i32(-8);
  if (argsCount(bytes("")) !== usize(0)) return i32(-9);

  const j1 = joinPath(alloc, bytes("/tmp/base/"), bytes("/sub/file.conf"));
  if (!bytesEqual(j1, bytes("/tmp/base/sub/file.conf"))) return i32(-10);
  const j2 = joinPath(alloc, bytes("dir"), bytes("cfg"));
  if (!bytesEqual(j2, bytes("dir/cfg"))) return i32(-11);
  return i32(100);
}

function testFsAndClock(alloc: Alloc, ffi: Ffi, baseDir: Vec<U8>): I32 {
  "use owned";
  const sub = joinPath(alloc, baseDir, bytes("nested/dir"));
  const mk = mkdirAll(ffi, sub);
  if (mk.kind === "err") return i32(-20);
  if (!isDirectory(ffi, sub)) return i32(-21);
  if (!fileExists(ffi, sub)) return i32(-22);

  const fpath = joinPath(alloc, sub, bytes("sample.bin"));
  const payload = Vec.create<U8>(alloc, usize(16));
  payload.extendFromSlice(bytes("hi\\0UTF8:"));
  payload.extendFromSlice(bytes("あ"));
  const wr = writeFile(ffi, fpath, payload);
  if (wr.kind === "err") return i32(-23);
  if (!fileExists(ffi, fpath) || isDirectory(ffi, fpath)) return i32(-24);

  const rd = readFile(alloc, ffi, fpath);
  if (rd.kind === "err") return i32(-25);
  if (!bytesEqual(rd.value, payload)) return i32(-26);

  // Overwrite atomically and read back
  const awr = writeFileAtomic(ffi, fpath, bytes("atomic-v2"));
  if (awr.kind === "err") return i32(-27);
  const ard = readFile(alloc, ffi, fpath);
  if (ard.kind === "err") return i32(-28);
  if (!bytesEqual(ard.value, bytes("atomic-v2"))) return i32(-29);

  // Empty file round-trip
  const emptyPath = joinPath(alloc, sub, bytes("empty.txt"));
  const ew = writeFile(ffi, emptyPath, bytes(""));
  if (ew.kind === "err") return i32(-30);
  const er = readFile(alloc, ffi, emptyPath);
  if (er.kind === "err" || er.value.length !== usize(0)) return i32(-31);

  // Opening a directory must fail cleanly with is_dir
  const dirRead = readFile(alloc, ffi, sub);
  if (dirRead.kind !== "err" || dirRead.error.code !== "is_dir") return i32(-32);

  // Missing file -> not_found; interior NUL -> invalid_arg
  const missingPath = joinPath(alloc, sub, bytes("nope.txt"));
  const missingRead = readFile(alloc, ffi, missingPath);
  if (missingRead.kind !== "err" || missingRead.error.code !== "not_found") return i32(-33);
  const nulRead = readFile(alloc, ffi, bytes("bad\\0path"));
  if (nulRead.kind !== "err" || nulRead.error.code !== "invalid_arg") return i32(-34);

  const rm = removeFile(ffi, fpath);
  if (rm.kind === "err" || fileExists(ffi, fpath)) return i32(-35);

  const cwd = getCwd(alloc, ffi);
  if (cwd.kind === "err" || cwd.value.length === usize(0)) return i32(-36);
  const missingEnv = getEnv(alloc, ffi, bytes("TRIAD_DEFINITELY_UNSET_ENV_VAR_9876"));
  if (missingEnv !== undefined) return i32(-37);

  const t0: I64 = monotonicNowNs(ffi);
  sleepMs(ffi, u32(15));
  const t1: I64 = monotonicNowNs(ffi);
  const ms1: I64 = monotonicNowMs(ffi);
  const wall: I64 = wallTimeMs(ffi);
  if (t1 < t0 || ms1 < i64(0n) || wall < i64(1700000000000n)) return i32(-38);
  return i32(200);
}

function runFsSuite(alloc: Alloc, ffi: Ffi): I32 {
  "use owned";
  const cwd = getCwd(alloc, ffi);
  if (cwd.kind === "err") return i32(-19);
  const scratch = joinPath(alloc, cwd.value, bytes("_triad_std_nat_work"));
  return testFsAndClock(alloc, ffi, scratch);
}

test("std/native helpers and fs/clock in safe strict code", (t) => {
  const alloc = t.alloc();
  const ffi = t.ffi();
  t.eq(testHelpers(alloc), i32(100));
  t.eq(runFsSuite(alloc, ffi), i32(200));
});
`,
      "utf8",
    );

    // Stock tsc --noEmit accepts consumer code
    expect(
      execFileSync(process.execPath, [TSC_BIN, "-p", cfgPath], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      }),
    ).toBe("");

    // Wasm backend rejects because std/native uses C FFI (E4009)
    const wasmAttempt = await runTestFile(unitFile, { backend: "wasm", session: getSession() });
    expect(wasmAttempt.diagnostics.some((d) => d.code === "E4009")).toBe(true);

    // Run inside a dedicated work dir so _triad_std_nat_work stays inside temp dir
    const workCwd = makeTempDir("triad-5c-std-cwd-");
    const prevCwd = process.cwd();
    process.chdir(workCwd);
    try {
      const cTest = await runTestFile(unitFile, { backend: "c", session: getSession() });
      expect(cTest.diagnostics).toEqual([]);
      expect(cTest.results[0]?.ok, cTest.results[0]?.failure).toBe(true);
    } finally {
      process.chdir(prevCwd);
    }
  }, 30_000);

  test("standalone native executable (--release --strict) using @kw4r3n/triad-std/native without user unsafe: args, env, files, stdout/stderr, runCommand, spawnDetached", async () => {
    const dir = makeTempDir("triad-5c-std-app-");
    writeStdNativeConfig(dir);
    const appFile = join(dir, "app.ts");
    writeFileSync(
      appFile,
      `import {
  Vec, bytes, i32, u8, usize,
  type Alloc, type Ffi, type Ref, type Slice, type i32 as I32, type u8 as U8,
} from "@kw4r3n/triad-core";
import {
  argRange,
  argsCount,
  bytesEqual,
  fileExists,
  flushStderr,
  flushStdout,
  getCwd,
  getEnv,
  joinPath,
  mkdirAll,
  pushNulArg,
  readFile,
  runCommand,
  spawnDetached,
  writeFileAtomic,
  writeStderr,
  writeStdout,
} from "@kw4r3n/triad-std/native";

function readArgBytes(alloc: Alloc, args: Ref<Slice<U8>>, idx: usize): Vec<U8> {
  "use owned";
  const r = argRange(args, idx);
  if (r === undefined || r.end < r.start || r.end > args.length) {
    return Vec.create<U8>(alloc, usize(0));
  }
  const out = Vec.create<U8>(alloc, r.end - r.start);
  out.extendFromSlice(args.borrowSlice(r.start, r.end));
  return out;
}

export function main(alloc: Alloc, ffi: Ffi, args: Ref<Slice<U8>>): I32 {
  "use owned";
  if (argsCount(args) < usize(3)) {
    void writeStderr(ffi, bytes("usage: app <nodeBin> <workDir> <mode>\\n"));
    flushStderr(ffi);
    return i32(2);
  }

  const nodeBin = readArgBytes(alloc, args, usize(0));
  const workDir = readArgBytes(alloc, args, usize(1));
  const mode = readArgBytes(alloc, args, usize(2));

  // Verify getEnv & writeStdout
  const envVal = getEnv(alloc, ffi, bytes("TRIAD_STD_NATIVE_VAR"));
  if (envVal === undefined || !bytesEqual(envVal, bytes("hello-env-日本語"))) {
    return i32(11);
  }
  const cwd = getCwd(alloc, ffi);
  if (cwd.kind === "err") return i32(12);

  const subDir = joinPath(alloc, workDir, bytes("sub"));
  if (mkdirAll(ffi, subDir).kind === "err") return i32(13);
  const cfgPath = joinPath(alloc, subDir, bytes("state.txt"));
  if (writeFileAtomic(ffi, cfgPath, mode).kind === "err") return i32(14);
  const readBack = readFile(alloc, ffi, cfgPath);
  if (readBack.kind === "err" || !bytesEqual(readBack.value, mode)) return i32(15);

  if (bytesEqual(mode, bytes("run-ok"))) {
    const argv = Vec.create<U8>(alloc, usize(128));
    pushNulArg(argv, nodeBin);
    pushNulArg(argv, bytes("-e"));
    pushNulArg(argv, bytes("process.exit(17)"));
    const rc = runCommand(ffi, argv);
    if (rc.kind === "err") return i32(16);
    if (rc.value !== i32(17)) return i32(17);

    // Missing executable -> not_found
    const badArgv = Vec.create<U8>(alloc, usize(64));
    pushNulArg(badArgv, bytes("triad_nonexistent_cmd_xyz_999"));
    const badRc = runCommand(ffi, badArgv);
    if (badRc.kind !== "err" || badRc.error.code !== "not_found") return i32(18);

    // spawnDetached writing a marker file
    const markerPath = joinPath(alloc, workDir, bytes("detached.txt"));
    const detArgv = Vec.create<U8>(alloc, usize(128));
    pushNulArg(detArgv, nodeBin);
    pushNulArg(detArgv, bytes("-e"));
    pushNulArg(detArgv, bytes("require('fs').writeFileSync(process.argv[1], 'detached-ok')"));
    pushNulArg(detArgv, markerPath);
    const detRes = spawnDetached(ffi, detArgv);
    if (detRes.kind === "err") return i32(19);

    const badDet = spawnDetached(ffi, badArgv);
    if (badDet.kind !== "err" || badDet.error.code !== "not_found") return i32(20);

    void writeStdout(ffi, envVal);
    void writeStdout(ffi, bytes("\\n"));
    flushStdout(ffi);
    return fileExists(ffi, cfgPath) ? i32(0) : i32(21);
  }

  return i32(22);
}
`,
      "utf8",
    );

    const outDir = join(dir, "dist");
    const built = await buildProject({
      entryFile: appFile,
      outDir,
      target: "native",
      mode: "app",
      release: true,
      strict: true,
      proveCache: false,
      session: getSession(),
    });
    expect(built.diagnostics).toEqual([]);
    expect(built.outputs).toHaveLength(1);

    const workDir = join(dir, "work");
    mkdirSync(workDir, { recursive: true });
    const binPath = built.outputs[0]!;
    const execRes = spawnSync(binPath, [process.execPath, workDir, "run-ok"], {
      cwd: dir,
      env: { ...process.env, TRIAD_STD_NATIVE_VAR: "hello-env-日本語" },
      encoding: "utf8",
    });
    expect(execRes.status).toBe(0);
    expect(normOut(execRes.stdout)).toBe("hello-env-日本語\n");
    expect(readFileSync(join(workDir, "sub", "state.txt"), "utf8")).toBe("run-ok");

    // Detached child creates marker asynchronously: poll briefly
    const marker = join(workDir, "detached.txt");
    const deadline = Date.now() + 5000;
    while (!existsSync(marker) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(existsSync(marker)).toBe(true);
    expect(readFileSync(marker, "utf8")).toBe("detached-ok");

    // CLI triad run --target=native also works cleanly without local tsconfig paths when importing workspace std or local cfg
    const badCli = runSubprocessCli(["run", "--target=native", "--json", appFile], dir, {
      ...process.env,
      TRIAD_STD_NATIVE_VAR: "hello-env-日本語",
    });
    expect(badCli.status).toBe(2);
    const runObj = parseNdjson(badCli.stdout).find((o) => o.kind === "run");
    expect(normOut(runObj?.stderr)).toBe("usage: app <nodeBin> <workDir> <mode>\n");
  }, 30_000);
});
