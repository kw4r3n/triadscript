import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, test } from "vitest";
import { trap, type OwnedStruct, type Result, type RtAudioKernel } from "@kw4r3n/triad-core";
import { createHostAlloc } from "@kw4r3n/triad-core/internal";
import {
  loadSdl,
  resetSdlCacheForTest,
  type SdlAddon,
  type SdlAudioHandle,
  type SdlError,
  type SdlLoadOptions,
  type SdlRawEvent,
  type SdlWindowHandle,
} from "../../sdl/src/index.ts";
import { SDL_ADDON_C_SOURCE } from "../../sdl/src/addon-c.ts";
import {
  ALLOC_STATS_SYMBOL,
  CONSUME_OWNED_STRUCT_SYMBOL,
  RT_KERNEL_SYMBOL,
  emitNodeAddonC,
  lowerFileToIr,
  pkgConfigCflags,
  pkgConfigLibs,
} from "../src/index.ts";
import {
  REPO_ROOT,
  compileTestNodeAddon,
  getTestNodeIncludeDir,
  useSharedTsSession,
} from "./helpers.ts";

const { getSession, makeTempDir } = useSharedTsSession("triad-5b2-sdl-");

const SDL_PKG_DIR = join(REPO_ROOT, "packages", "sdl");
const TSC_BIN = join(REPO_ROOT, "node_modules", "typescript", "bin", "tsc");

let cachedHasSdl3: boolean | undefined;
function hasSdl3(): boolean {
  if (cachedHasSdl3 === undefined) {
    cachedHasSdl3 = spawnSync("pkg-config", ["--exists", "sdl3"], { stdio: "ignore" }).status === 0;
  }
  return cachedHasSdl3;
}

function getNodeIncludeDir(): string {
  return getTestNodeIncludeDir();
}

function compileTriadNapiAddon(dir: string, name: string, tsFile: string) {
  const { diagnostics, ir } = lowerFileToIr(tsFile, { session: getSession() });
  expect(diagnostics).toEqual([]);
  const cSrc = emitNodeAddonC(ir!);
  const srcPath = join(dir, `${name}.c`);
  const outPath = join(dir, `${name}.node`);
  writeFileSync(srcPath, cSrc, "utf8");
  compileTestNodeAddon({ srcPath, outPath });
  const mod = {
    exports: {} as {
      createInstance(opts?: { trap?: typeof trap }): Record<string, unknown>;
    },
  };
  process.dlopen(mod, outPath);
  return { addon: mod.exports, ir: ir! };
}

function mustOk<T>(res: Result<T, SdlError>, label: string): T {
  if (res.kind === "err") {
    throw new Error(`${label} failed (${res.error.code}): ${res.error.message}`);
  }
  return res.value;
}

function makePrivateCache(parentDir: string, name = "sdl-cache"): string {
  const cacheDir = join(parentDir, name);
  mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
  chmodSync(cacheDir, 0o700);
  return cacheDir;
}

afterEach(() => {
  resetSdlCacheForTest();
});

describe("Stage 5B2-1: @kw4r3n/triad-sdl package, type-stripping, and types:[] compatibility", () => {
  test("root package.json, packages/sdl/package.json, and Node 24 type-stripping invariants hold", () => {
    const rootPkg = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")) as {
      readonly devDependencies: Record<string, string>;
    };
    expect(rootPkg.devDependencies["@kw4r3n/triad-sdl"]).toBe("workspace:*");
    const devKeys = Object.keys(rootPkg.devDependencies);
    const sdlIdx = devKeys.indexOf("@kw4r3n/triad-sdl");
    const coreIdx = devKeys.indexOf("@kw4r3n/triad-core");
    const stdIdx = devKeys.indexOf("@kw4r3n/triad-std");
    expect(sdlIdx).toBeGreaterThan(coreIdx);
    expect(stdIdx).toBeGreaterThan(sdlIdx);

    const sdlPkg = JSON.parse(readFileSync(join(SDL_PKG_DIR, "package.json"), "utf8")) as {
      readonly name: string;
      readonly type: string;
      readonly exports: {
        readonly ".": {
          readonly types: string;
          readonly import: string;
          readonly default: string;
        };
      };
    };
    expect(sdlPkg.name).toBe("@kw4r3n/triad-sdl");
    expect(sdlPkg.type).toBe("module");
    expect(sdlPkg.exports["."]).toEqual({
      types: "./src/index.d.ts",
      import: "./src/index.ts",
      default: "./src/index.ts",
    });

    const dts = readFileSync(join(SDL_PKG_DIR, "src", "index.d.ts"), "utf8");
    expect(dts).not.toMatch(/node:/);
    expect(dts).not.toMatch(/\b(Window|Document|AudioContext|HTMLElement|CanvasRenderingContext2D|NodeJS|Buffer)\b/);

    for (const rel of ["index.ts", "addon-c.ts"]) {
      const src = readFileSync(join(SDL_PKG_DIR, "src", rel), "utf8");
      expect(src).not.toMatch(/^\s*(?:export\s+)?enum\s+/m);
      expect(src).not.toMatch(/^\s*(?:export\s+)?namespace\s+/m);
      expect(src).not.toMatch(/\bconstructor\s*\([^)]*\b(?:public|private|protected|readonly)\b/);
    }

    // Importing packages/sdl/src/index.ts directly under Node native type-stripping never throws.
    const nodeRes = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import * as sdl from ${JSON.stringify(pathToFileURL(join(SDL_PKG_DIR, "src", "index.ts")).href)};
console.log(typeof sdl.loadSdl, typeof sdl.resetSdlCacheForTest);`,
      ],
      { encoding: "utf8" },
    );
    expect(nodeRes.status).toBe(0);
    expect(nodeRes.stdout.trim()).toBe("function function");
  });

  test("consumer with types:[] and exactOptionalPropertyTypes:true typechecks @kw4r3n/triad-sdl under NodeNext and Bundler", () => {
    const dir = makeTempDir("triad-5b2-sdl-tsc-");
    const triadScope = join(dir, "node_modules", "@kw4r3n");
    mkdirSync(triadScope, { recursive: true });
    symlinkSync(join(REPO_ROOT, "packages", "core"), join(triadScope, "triad-core"), "dir");
    symlinkSync(SDL_PKG_DIR, join(triadScope, "triad-sdl"), "dir");

    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({ name: "triad-5b2-sdl-consumer", private: true, type: "module" }, null, 2),
      "utf8",
    );

    const commonOpts = {
      target: "ES2024",
      lib: ["ES2024", "ESNext.Disposable"],
      strict: true,
      noUncheckedIndexedAccess: true,
      exactOptionalPropertyTypes: true,
      allowImportingTsExtensions: true,
      verbatimModuleSyntax: true,
      noEmit: true,
      types: [],
    };

    writeFileSync(
      join(dir, "tsconfig.json"),
      JSON.stringify(
        {
          compilerOptions: {
            ...commonOpts,
            module: "NodeNext",
            moduleResolution: "NodeNext",
          },
          include: ["./consumer.ts"],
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
            ...commonOpts,
            module: "ESNext",
            moduleResolution: "Bundler",
            paths: {
              "@kw4r3n/triad-core": [join(REPO_ROOT, "packages", "core", "src", "index.ts")],
              "@kw4r3n/triad-sdl": [join(SDL_PKG_DIR, "src", "index.d.ts")],
            },
          },
          include: ["./consumer.ts"],
        },
        null,
        2,
      ),
      "utf8",
    );

    writeFileSync(
      join(dir, "consumer.ts"),
      `import type { Result } from "@kw4r3n/triad-core";
import {
  loadSdl,
  resetSdlCacheForTest,
  type SdlAddon,
  type SdlAudioHandle,
  type SdlError,
  type SdlLoadOptions,
  type SdlRawEvent,
  type SdlWindowHandle,
} from "@kw4r3n/triad-sdl";

export async function exerciseTypes(boxObj: object, pixels: Uint8Array): Promise<SdlError | undefined> {
  const opts: SdlLoadOptions = { cacheDir: "/tmp/c" };
  const res: Result<SdlAddon, SdlError> = loadSdl(opts);
  if (res.kind === "err") return res.error;
  const sdl: SdlAddon = res.value;

  const aRes: Result<SdlAudioHandle, SdlError> = sdl.openAudio(48000, 2, boxObj, 1n, 2n, 512);
  if (aRes.kind === "ok") {
    const ah: SdlAudioHandle = aRes.value;
    const r1: Result<void, SdlError> = sdl.resumeAudio(ah);
    const r2: Result<void, SdlError> = sdl.pauseAudio(ah);
    if (r1.kind === "err") return r1.error;
    if (r2.kind === "err") return r2.error;
    sdl.closeAudio(ah);
  }

  const wRes: Result<SdlWindowHandle, SdlError> = sdl.openWindow("Win", 320, 240, true);
  if (wRes.kind === "ok") {
    const wh: SdlWindowHandle = wRes.value;
    sdl.clear(wh, 0, 0, 0, 255);
    sdl.fillRect(wh, 1, 2, 10, 20, 255, 0, 0, 255);
    sdl.strokeRect(wh, 1, 2, 10, 20, 0, 255, 0, 255);
    sdl.drawLine(wh, 0, 0, 10, 10, 0, 0, 255, 255);
    sdl.drawText(wh, 4, 4, "hi", 255, 255, 255, 255);
    sdl.blitRgba(wh, pixels, 1, 1, 0, 0, 1, 1);
    sdl.present(wh);
    const setClipRes: Result<void, SdlError> = sdl.setClipboardText(wh, "hello");
    const getClipRes: Result<string, SdlError> = sdl.getClipboardText(wh);
    if (setClipRes.kind === "err") return setClipRes.error;
    if (getClipRes.kind === "err") return getClipRes.error;
    void getClipRes.value.length;
    const evs: SdlRawEvent[] = sdl.pollEvents(wh);
    for (const ev of evs) {
      switch (ev.kind) {
        case "pointerDown":
        case "pointerUp":
          void (ev.x + ev.y + ev.button);
          break;
        case "pointerMove":
          void (ev.x + ev.y + ev.buttons);
          break;
        case "wheel":
          void (ev.dx + ev.dy);
          break;
        case "keyDown":
          void (ev.key + String(ev.repeat) + String(ev.shift));
          break;
        case "keyUp":
          void (ev.key + String(ev.ctrl) + String(ev.alt));
          break;
        case "resize":
          void (ev.width + ev.height);
          break;
        case "textInput":
          void ev.text.length;
          break;
        case "close":
          break;
      }
    }
    sdl.closeWindow(wh);
  }

  await sdl.yieldTick();
  resetSdlCacheForTest();
  return undefined;
}
`,
      "utf8",
    );

    for (const cfg of ["tsconfig.json", "tsconfig.bundler.json"]) {
      const res = spawnSync(process.execPath, [TSC_BIN, "-p", join(dir, cfg), "--noEmit"], {
        encoding: "utf8",
      });
      if (res.status !== 0) {
        throw new Error(`consumer ${cfg} failed:\n${res.stdout}\n${res.stderr}`);
      }
      expect(res.status).toBe(0);
    }

    // Also typecheck @kw4r3n/triad-sdl source directly against root tsconfig.json
    const rootTsc = spawnSync(
      process.execPath,
      [TSC_BIN, "-p", join(REPO_ROOT, "tsconfig.json"), "--noEmit"],
      { encoding: "utf8" },
    );
    if (rootTsc.status !== 0) {
      throw new Error(`root tsc failed:\n${rootTsc.stdout}\n${rootTsc.stderr}`);
    }
    expect(rootTsc.status).toBe(0);

    // Keep unused runtime-type imports referenced for tsc verification of index.ts vs index.d.ts parity
    const checkAssignable: (o: SdlLoadOptions) => Result<SdlAddon, SdlError> = loadSdl;
    expect(typeof checkAssignable).toBe("function");
  });
});

describe("Stage 5B2-1: loadSdl resolution, caching, sanitization, and failure modes", () => {
  test("returns ENOTSUP on unsupported platforms", () => {
    const origDesc = Object.getOwnPropertyDescriptor(process, "platform");
    Object.defineProperty(process, "platform", { value: "freebsd", configurable: true });
    try {
      const res = loadSdl();
      expect(res.kind).toBe("err");
      if (res.kind === "err") {
        expect(res.error.code).toBe("ENOTSUP");
      }
    } finally {
      if (origDesc) Object.defineProperty(process, "platform", origDesc);
    }
  });

  test("handles missing/invalid addonPath, TRIAD_SDL_ADDON, pkgConfig, nodeIncludeDir, cc, and cacheDir without throwing", () => {
    const dir = makeTempDir("triad-5b2-sdl-errs-");

    // 1. Explicit addonPath missing / empty / invalid ELF / incomplete exports
    const emptyPathRes = loadSdl({ addonPath: "" });
    expect(emptyPathRes.kind).toBe("err");
    if (emptyPathRes.kind === "err") expect(emptyPathRes.error.code).toBe("ENOENT");

    const missingAddonRes = loadSdl({ addonPath: join(dir, "missing.node") });
    expect(missingAddonRes.kind).toBe("err");
    if (missingAddonRes.kind === "err") expect(missingAddonRes.error.code).toBe("ENOENT");

    const badElf = join(dir, "bad.node");
    writeFileSync(badElf, "not a shared object", "utf8");
    const badElfRes = loadSdl({ addonPath: badElf });
    expect(badElfRes.kind).toBe("err");
    if (badElfRes.kind === "err") expect(badElfRes.error.code).toBe("EIO");

    const incompleteAddon = join(dir, "incomplete.cjs");
    writeFileSync(incompleteAddon, "module.exports = { openAudio() {} };", "utf8");
    const incompleteRes = loadSdl({ addonPath: incompleteAddon });
    expect(incompleteRes.kind).toBe("err");
    if (incompleteRes.kind === "err") expect(incompleteRes.error.code).toBe("EIO");

    // 2. TRIAD_SDL_ADDON env missing does not fall back to build
    const prevEnvAddon = process.env.TRIAD_SDL_ADDON;
    process.env.TRIAD_SDL_ADDON = join(dir, "env-missing.node");
    try {
      const envRes = loadSdl({ cacheDir: makePrivateCache(dir) });
      expect(envRes.kind).toBe("err");
      if (envRes.kind === "err") expect(envRes.error.code).toBe("ENOENT");
    } finally {
      if (prevEnvAddon === undefined) delete process.env.TRIAD_SDL_ADDON;
      else process.env.TRIAD_SDL_ADDON = prevEnvAddon;
    }

    // 3. Missing or failing pkgConfig
    const missingPkgCfg = loadSdl({
      pkgConfig: join(dir, "no-such-pkg-config"),
      cacheDir: makePrivateCache(dir, "c1"),
    });
    expect(missingPkgCfg.kind).toBe("err");
    if (missingPkgCfg.kind === "err") expect(missingPkgCfg.error.code).toBe("ENOENT");

    if (process.platform !== "win32") {
      const failingPkgCfg = join(dir, "fail-pkg-config.sh");
      writeFileSync(failingPkgCfg, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
      const failingPkgRes = loadSdl({
        pkgConfig: failingPkgCfg,
        cacheDir: makePrivateCache(dir, "c2"),
      });
      expect(failingPkgRes.kind).toBe("err");
      if (failingPkgRes.kind === "err") expect(failingPkgRes.error.code).toBe("ENOENT");

      // Create a minimal passing pkg-config script for subsequent toolchain failure checks
      const okPkgCfg = join(dir, "ok-pkg-config.sh");
      writeFileSync(okPkgCfg, "#!/bin/sh\necho '-I/usr/include -lSDL3'\n", { mode: 0o755 });

      // 4. Missing nodeIncludeDir
      const emptyIncDir = join(dir, "empty-inc");
      mkdirSync(emptyIncDir);
      const badIncRes = loadSdl({
        pkgConfig: okPkgCfg,
        nodeIncludeDir: emptyIncDir,
        cacheDir: makePrivateCache(dir, "c3"),
      });
      expect(badIncRes.kind).toBe("err");
      if (badIncRes.kind === "err") expect(badIncRes.error.code).toBe("ENOENT");

      // 5. Missing cc and failing cc
      const missingCcRes = loadSdl({
        pkgConfig: okPkgCfg,
        cc: join(dir, "no-such-cc"),
        cacheDir: makePrivateCache(dir, "c4"),
      });
      expect(missingCcRes.kind).toBe("err");
      if (missingCcRes.kind === "err") expect(missingCcRes.error.code).toBe("ENOENT");

      const failingCc = join(dir, "fail-cc.sh");
      writeFileSync(
        failingCc,
        "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then echo 'fake-cc 1.0'; exit 0; fi\necho 'forced compile error' >&2\nexit 1\n",
        { mode: 0o755 },
      );
      const failingCcRes = loadSdl({
        pkgConfig: okPkgCfg,
        cc: failingCc,
        cacheDir: makePrivateCache(dir, "c5"),
      });
      expect(failingCcRes.kind).toBe("err");
      if (failingCcRes.kind === "err") {
        expect(failingCcRes.error.code).toBe("EIO");
        expect(failingCcRes.error.message).toContain("forced compile error");
      }

      // 6. Unusable cacheDir: file, symlink, and non-0700 directory
      const fileCache = join(dir, "file-cache");
      writeFileSync(fileCache, "not a dir", "utf8");
      const fileCacheRes = loadSdl({ pkgConfig: okPkgCfg, cacheDir: fileCache });
      expect(fileCacheRes.kind).toBe("err");
      if (fileCacheRes.kind === "err") expect(fileCacheRes.error.code).toBe("EIO");

      const symTarget = makePrivateCache(dir, "sym-target");
      const symCache = join(dir, "sym-cache");
      symlinkSync(symTarget, symCache);
      const symCacheRes = loadSdl({ pkgConfig: okPkgCfg, cacheDir: symCache });
      expect(symCacheRes.kind).toBe("err");
      if (symCacheRes.kind === "err") expect(symCacheRes.error.code).toBe("EIO");

      const worldDir = join(dir, "world-dir");
      mkdirSync(worldDir, { mode: 0o755 });
      chmodSync(worldDir, 0o755);
      const worldDirRes = loadSdl({ pkgConfig: okPkgCfg, cacheDir: worldDir });
      expect(worldDirRes.kind).toBe("err");
      if (worldDirRes.kind === "err") expect(worldDirRes.error.code).toBe("EIO");
    } else if (hasSdl3()) {
      const emptyIncDir = join(dir, "empty-inc");
      mkdirSync(emptyIncDir);
      const badIncRes = loadSdl({ nodeIncludeDir: emptyIncDir, cacheDir: makePrivateCache(dir, "c3") });
      expect(badIncRes.kind).toBe("err");
      if (badIncRes.kind === "err") expect(badIncRes.error.code).toBe("ENOENT");

      const missingCcRes = loadSdl({ cc: join(dir, "no-such-cc"), cacheDir: makePrivateCache(dir, "c4") });
      expect(missingCcRes.kind).toBe("err");
      if (missingCcRes.kind === "err") expect(missingCcRes.error.code).toBe("ENOENT");

      const fileCache = join(dir, "file-cache");
      writeFileSync(fileCache, "not a dir", "utf8");
      const fileCacheRes = loadSdl({ cacheDir: fileCache });
      expect(fileCacheRes.kind).toBe("err");
      if (fileCacheRes.kind === "err") expect(fileCacheRes.error.code).toBe("EIO");
    }
  });

  test.skipIf(!hasSdl3())(
    "compiles SDL_ADDON_C_SOURCE with -Wall -Wextra -Werror, sanitizes pkg-config flags, caches on disk + memory, and resolves sibling triad-sdl.node",
    () => {
      const dir = makeTempDir("triad-5b2-sdl-build-");

      // Strict -Wall -Wextra -Werror check on embedded C source
      const cflags = [...pkgConfigCflags("sdl3")];
      const ldflags = [...pkgConfigLibs("sdl3")];
      const werrorC = join(dir, "werror-check.c");
      writeFileSync(werrorC, SDL_ADDON_C_SOURCE, "utf8");
      compileTestNodeAddon({
        srcPath: werrorC,
        outPath: join(dir, "werror-check.node"),
        extraCflags: cflags,
        extraLdflags: ldflags,
      });

      const cacheDir = makePrivateCache(dir, "build-cache");
      let cachedNodePath: string;
      if (process.platform !== "win32") {
        // Malicious flags from pkg-config are stripped while real sdl3 flags pass through
        const evilPkgCfg = join(dir, "evil-pkg-config.sh");
        writeFileSync(
          evilPkgCfg,
          `#!/bin/sh
real_flags=$(pkg-config --cflags --libs sdl3)
echo "$real_flags -fplugin=/tmp/evil.so @/tmp/resp.txt -Wl,-plugin,/tmp/evil.so -o /tmp/hijack -Xlinker -plugin"
`,
          { mode: 0o755 },
        );
        const argsLog = join(dir, "cc-args.log");
        const compileCountFile = join(dir, "cc-count.txt");
        writeFileSync(compileCountFile, "0", "utf8");
        const wrapperCc = join(dir, "wrap-cc.sh");
        writeFileSync(
          wrapperCc,
          `#!/bin/sh
if [ "$1" != "--version" ]; then
  n=$(cat ${JSON.stringify(compileCountFile)})
  echo $((n + 1)) > ${JSON.stringify(compileCountFile)}
  printf '%s\n' "$@" >> ${JSON.stringify(argsLog)}
fi
exec cc "$@"
`,
          { mode: 0o755 },
        );

        const res1 = loadSdl({ pkgConfig: evilPkgCfg, cc: wrapperCc, cacheDir });
        const addon1 = mustOk(res1, "loadSdl first build");
        expect(typeof addon1.openAudio).toBe("function");
        expect(typeof addon1.openWindow).toBe("function");
        expect(typeof addon1.yieldTick).toBe("function");

        const recordedArgs = readFileSync(argsLog, "utf8");
        expect(recordedArgs).not.toContain("-fplugin=/tmp/evil.so");
        expect(recordedArgs).not.toContain("@/tmp/resp.txt");
        expect(recordedArgs).not.toContain("-Wl,-plugin,/tmp/evil.so");
        expect(recordedArgs).not.toContain("/tmp/hijack");
        expect(readFileSync(compileCountFile, "utf8").trim()).toBe("1");

        const entries = readdirSync(cacheDir);
        const nodeEntries = entries.filter((n) => n.endsWith(".node"));
        expect(nodeEntries).toHaveLength(1);
        expect(entries.filter((n) => n.startsWith(".tmp-"))).toEqual([]);
        expect(nodeEntries[0]).toMatch(/^triad-sdl-[0-9a-f]{32}\.node$/);
        cachedNodePath = join(cacheDir, nodeEntries[0]!);
        expect(lstatSync(cacheDir).mode & 0o777).toBe(0o700);
        const mtime1 = statSync(cachedNodePath).mtimeMs;

        // Disk cache hit after in-memory cache reset: compile wrapper is NOT invoked to recompile
        resetSdlCacheForTest();
        const res2 = loadSdl({ pkgConfig: evilPkgCfg, cc: wrapperCc, cacheDir });
        mustOk(res2, "loadSdl disk cache hit");
        expect(readFileSync(compileCountFile, "utf8").trim()).toBe("1");
        expect(statSync(cachedNodePath).mtimeMs).toBe(mtime1);
      } else {
        const res1 = loadSdl({ cacheDir });
        const addon1 = mustOk(res1, "loadSdl first build");
        expect(typeof addon1.openAudio).toBe("function");
        expect(typeof addon1.openWindow).toBe("function");
        expect(typeof addon1.yieldTick).toBe("function");
        const entries = readdirSync(cacheDir);
        const nodeEntries = entries.filter((n) => n.endsWith(".node"));
        expect(nodeEntries).toHaveLength(1);
        expect(entries.filter((n) => n.startsWith(".tmp-"))).toEqual([]);
        cachedNodePath = join(cacheDir, nodeEntries[0]!);
      }

      // Default loadSdl() in-memory caching + resetSdlCacheForTest()
      resetSdlCacheForTest();
      const def1 = mustOk(loadSdl(), "default loadSdl #1");
      const def2 = mustOk(loadSdl(), "default loadSdl #2");
      expect(def2).toBe(def1);
      resetSdlCacheForTest();
      const def3 = mustOk(loadSdl(), "default loadSdl #3");
      expect(def3).not.toBe(def1);

      // Sibling ./triad-sdl.node resolution works without pkg-config or cc
      const siblingDir = join(dir, "relocated-sdl");
      mkdirSync(siblingDir);
      const siblingCoreScope = join(siblingDir, "node_modules", "@kw4r3n");
      mkdirSync(siblingCoreScope, { recursive: true });
      symlinkSync(join(REPO_ROOT, "packages", "core"), join(siblingCoreScope, "triad-core"), "dir");
      for (const f of ["index.ts", "addon-c.ts", "index.d.ts"]) {
        copyFileSync(join(SDL_PKG_DIR, "src", f), join(siblingDir, f));
      }
      copyFileSync(cachedNodePath, join(siblingDir, "triad-sdl.node"));
      const sibRun = spawnSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `import { loadSdl } from ${JSON.stringify(pathToFileURL(join(siblingDir, "index.ts")).href)};
const r = loadSdl();
if (r.kind === "err") { console.error(r.error); process.exit(1); }
console.log("sibling-ok", typeof r.value.openAudio, typeof r.value.openWindow);`,
        ],
        {
          encoding: "utf8",
          env: {
            ...process.env,
            TRIAD_SDL_PKG_CONFIG: join(dir, "no-pkg-config"),
            CC: join(dir, "no-cc"),
          },
        },
      );
      expect(sibRun.status).toBe(0);
      expect(sibRun.stdout.trim()).toBe("sibling-ok function function");
    },
    30_000,
  );
});

describe.skipIf(!hasSdl3())("Stage 5B2-1: real SDL3 audio callback, UAF safety, and display/events", () => {
  test("openAudio validates args, renders compiled rtAudioKernel via SDL_AUDIO_DRIVER=disk, and survives box.dispose() before closeAudio()", async () => {
    const dir = makeTempDir("triad-5b2-sdl-audio-");
    const dspFile = join(dir, "dsp.ts");
    writeFileSync(
      dspFile,
      `import {
  OwnedStruct,
  Ring,
  Vec,
  f32,
  rtAudioKernel,
  usize,
  type Alloc,
  type Mut,
  type RingRx,
  type RingTx,
  type Slice,
} from "@kw4r3n/triad-core";

type ToneState = {
  level: f32;
  readonly coeffs: Vec<f32>;
  readonly rx: RingRx<f32>;
};

type ToneBundle = {
  readonly tx: RingTx<f32>;
  readonly st: OwnedStruct<ToneState>;
};

export function makeTone(alloc: Alloc): OwnedStruct<ToneBundle> {
  "use owned";
  const { tx, rx } = Ring.create<f32>(alloc, 8);
  const coeffs = Vec.filled<f32>(alloc, usize(2), f32(0.25));
  const st = OwnedStruct.create<ToneState>({ level: f32(0.25), coeffs, rx });
  return OwnedStruct.create<ToneBundle>({ tx, st });
}

function renderTone(st: Mut<OwnedStruct<ToneState>>, out: Mut<Slice<f32>>, frames: usize): void {
  "use rt";
  while (true) {
    const next = st.rx.pop();
    if (next === undefined) break;
    st.level = next;
  }
  const gain = st.level;
  for (let i: usize = 0; i < frames; i += 1) {
    const base = usize(i * 2);
    out.set(base, gain);
    out.set(usize(base + 1), f32(-gain));
  }
}

export const toneKernel = rtAudioKernel(renderTone);
`,
      "utf8",
    );

    const compiled = compileTriadNapiAddon(dir, "dsp_addon", dspFile);
    const inst = compiled.addon.createInstance({ trap }) as Record<string, unknown> & {
      makeTone: (alloc: unknown) => OwnedStruct<{
        readonly tx: { push(v: number): boolean; dispose(): void };
        readonly st: unknown;
      }>;
      [CONSUME_OWNED_STRUCT_SYMBOL]: (handle: unknown) => {
        readonly tx: { push(v: number): boolean; dispose(): void };
        readonly st: unknown;
      };
      [RT_KERNEL_SYMBOL]: (id: string) => RtAudioKernel<unknown>;
      [ALLOC_STATS_SYMBOL]: () => { readonly liveAllocs: number; readonly liveBytes: number };
    };
    const kernelId = compiled.ir.rtAudioKernels![0]!.id;
    const kernel = inst[RT_KERNEL_SYMBOL](kernelId);
    const alloc = createHostAlloc();
    const sdl = mustOk(loadSdl(), "loadSdl for audio");

    // Validation checks (EINVAL)
    const dummyObj = {};
    for (const [sr, ch, bo, bp, fn, bf] of [
      [0, 2, dummyObj, 1n, 2n, undefined],
      [-48000, 2, dummyObj, 1n, 2n, undefined],
      [48000.5, 2, dummyObj, 1n, 2n, undefined],
      [Number.NaN, 2, dummyObj, 1n, 2n, undefined],
      [0x8000_0000, 2, dummyObj, 1n, 2n, undefined],
      [48000, 0, dummyObj, 1n, 2n, undefined],
      [48000, 33, dummyObj, 1n, 2n, undefined],
      [48000, 1.5, dummyObj, 1n, 2n, undefined],
      [48000, 2, null as unknown as object, 1n, 2n, undefined],
      [48000, 2, dummyObj, 0n, 2n, undefined],
      [48000, 2, dummyObj, 1n, 0n, undefined],
      [48000, 2, dummyObj, 1n, 2n, 0],
      [48000, 2, dummyObj, 1n, 2n, -16],
      [48000, 2, dummyObj, 1n, 2n, 12.5],
    ] as const) {
      const r = sdl.openAudio(sr, ch, bo, bp, fn, bf);
      expect(r.kind).toBe("err");
      if (r.kind === "err") expect(r.error.code).toBe("EINVAL");
    }

    const diskOut = join(dir, "disk-audio.raw");
    const prevDriver = process.env.SDL_AUDIO_DRIVER;
    const prevFile = process.env.SDL_AUDIO_DISK_OUTPUT_FILE;
    const prevScale = process.env.SDL_AUDIO_DISK_TIMESCALE;
    process.env.SDL_AUDIO_DRIVER = "disk";
    process.env.SDL_AUDIO_DISK_OUTPUT_FILE = diskOut;
    process.env.SDL_AUDIO_DISK_TIMESCALE = "0.05";

    let handle: SdlAudioHandle | undefined;
    let box: ReturnType<typeof kernel.init> | undefined;
    try {
      const bundle = inst.makeTone(alloc);
      const { tx, st } = inst[CONSUME_OWNED_STRUCT_SYMBOL](bundle);
      box = kernel.init(st);
      expect(box.boxPtr).not.toBe(0n);
      expect(box.renderCAddr).not.toBe(0n);
      expect(inst[ALLOC_STATS_SYMBOL]().liveAllocs).toBeGreaterThan(0);

      // Small bufferFrames (16) clamps safely to 64 and renders real audio frames
      const audioRes = sdl.openAudio(48000, 2, box, box.boxPtr, box.renderCAddr, 16);
      const audioHandle: SdlAudioHandle = mustOk(audioRes, "openAudio");
      handle = audioHandle;
      const openBox = box;
      const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

      const waitForDiskLevel = async (target: number): Promise<void> => {
        for (let i = 0; i < 400; i += 1) {
          if (existsSync(diskOut)) {
            let raw: Buffer | undefined;
            try {
              raw = readFileSync(diskOut);
            } catch (e) {
              const code = (e as NodeJS.ErrnoException).code;
              if (code !== "EBUSY" && code !== "EACCES" && code !== "ENOENT" && code !== "EPERM") throw e;
            }
            if (raw) {
              const limit = raw.length - (raw.length % 8);
              for (let off = 0; off < limit; off += 8) {
                if (Math.abs(raw.readFloatLE(off) - target) < 1e-5) {
                  return;
                }
              }
            }
          }
          await new Promise((r) => setTimeout(r, 10));
        }
        throw new Error(`diskOut did not flush frame with level ${target} within 4s`);
      };

      expect(sdl.resumeAudio(audioHandle)).toEqual({ kind: "ok", value: undefined });
      if (process.platform === "win32") {
        // Win32 SDL3 disk driver holds diskOut exclusively until closeAudio: verify PCM after close instead.
        await sleep(150);
        expect(tx.push(0.5)).toBe(true);
        await sleep(150);
      } else {
        await waitForDiskLevel(0.25);
        expect(tx.push(0.5)).toBe(true);
        await waitForDiskLevel(0.5);
      }

      // Pause then dispose box BEFORE closing audio: SDL thread must safely render silence with zero UAF
      expect(sdl.pauseAudio(audioHandle)).toEqual({ kind: "ok", value: undefined });
      expect(sdl.resumeAudio(audioHandle)).toEqual({ kind: "ok", value: undefined });
      await sleep(40);
      openBox.dispose();
      await sleep(40);

      sdl.closeAudio(audioHandle);
      sdl.closeAudio(audioHandle); // idempotent

      // Post-close resume/pause return EINVAL
      const postRes = sdl.resumeAudio(audioHandle);
      expect(postRes.kind).toBe("err");
      if (postRes.kind === "err") expect(postRes.error.code).toBe("EINVAL");
      const postPause = sdl.pauseAudio(audioHandle);
      expect(postPause.kind).toBe("err");
      if (postPause.kind === "err") expect(postPause.error.code).toBe("EINVAL");

      tx.dispose();
      expect(inst[ALLOC_STATS_SYMBOL]().liveAllocs).toBe(0);
      expect(inst[ALLOC_STATS_SYMBOL]().liveBytes).toBe(0);

      const raw = readFileSync(diskOut);
      expect(raw.length).toBeGreaterThan(1024);
      expect(raw.length % 8).toBe(0);
      const frameCount = raw.length / 8;
      let sawFirstLevel = false;
      let sawSecondLevel = false;
      for (let i = 0; i < frameCount; i++) {
        const l = raw.readFloatLE(i * 8);
        const r = raw.readFloatLE(i * 8 + 4);
        expect(Number.isFinite(l)).toBe(true);
        expect(Number.isFinite(r)).toBe(true);
        expect(Math.abs(l + r)).toBeLessThan(1e-6);
        if (Math.abs(l - 0.25) < 1e-5) sawFirstLevel = true;
        if (Math.abs(l - 0.5) < 1e-5) sawSecondLevel = true;
        // 0.5 must only appear after the 0.25 level has been seen
        if (sawSecondLevel) expect(sawFirstLevel).toBe(true);
      }
      expect(sawFirstLevel).toBe(true);
      expect(sawSecondLevel).toBe(true);
    } finally {
      // Never leak SDL audio refs / the kernel box into later tests, even when an assertion above threw.
      if (handle) sdl.closeAudio(handle);
      box?.dispose();
      if (prevDriver === undefined) delete process.env.SDL_AUDIO_DRIVER;
      else process.env.SDL_AUDIO_DRIVER = prevDriver;
      if (prevFile === undefined) delete process.env.SDL_AUDIO_DISK_OUTPUT_FILE;
      else process.env.SDL_AUDIO_DISK_OUTPUT_FILE = prevFile;
      if (prevScale === undefined) delete process.env.SDL_AUDIO_DISK_TIMESCALE;
      else process.env.SDL_AUDIO_DISK_TIMESCALE = prevScale;
    }
  }, 30_000);

  test("box_ref keeps box alive across GC until closeAudio and env cleanup hook shuts down open streams cleanly", () => {
    const dir = makeTempDir("triad-5b2-sdl-gc-");
    const dspFile = join(dir, "gc_dsp.ts");
    writeFileSync(
      dspFile,
      `import { f32, rtAudioKernel, usize, type Mut, type Slice } from "@kw4r3n/triad-core";
function renderConst(level: f32, out: Mut<Slice<f32>>, frames: usize): void {
  "use rt";
  for (let i: usize = 0; i < frames; i += 1) {
    out.set(i, level);
  }
}
export const k = rtAudioKernel(renderConst);
`,
      "utf8",
    );
    const { ir } = compileTriadNapiAddon(dir, "gc_dsp", dspFile);
    const addonPath = join(dir, "gc_dsp.node");
    const kernelId = ir.rtAudioKernels![0]!.id;
    const diskOut = join(dir, "gc-disk.raw");

    const script = `
import { createRequire } from "node:module";
import { loadSdl } from ${JSON.stringify(pathToFileURL(join(SDL_PKG_DIR, "src", "index.ts")).href)};
import { RT_KERNEL_SYMBOL } from ${JSON.stringify(pathToFileURL(join(REPO_ROOT, "packages", "compiler", "src", "index.ts")).href)};

const req = createRequire(import.meta.url);
const dspAddon = req(${JSON.stringify(addonPath)});
const inst = dspAddon.createInstance();
const kernel = inst[RT_KERNEL_SYMBOL](${JSON.stringify(kernelId)});
const sdlRes = loadSdl();
if (sdlRes.kind === "err") throw new Error(sdlRes.error.message);
const sdl = sdlRes.value;

let handle;
{
  let box = kernel.init(0.125);
  const openRes = sdl.openAudio(48000, 1, box, box.boxPtr, box.renderCAddr, 256);
  if (openRes.kind === "err") throw new Error(openRes.error.message);
  handle = openRes.value;
  box = undefined;
}
// GC must NOT finalize box while handle holds box_ref
global.gc();
const res = sdl.resumeAudio(handle);
if (res.kind === "err") throw new Error(res.error.message);
await new Promise((r) => setTimeout(r, 60));

// Leave handle open deliberately so sdl_env_cleanup tears down stream + box_ref on exit
console.log("gc-cleanup-ok");
`;
    const child = spawnSync(process.execPath, ["--expose-gc", "--input-type=module", "-e", script], {
      encoding: "utf8",
      env: {
        ...process.env,
        SDL_AUDIO_DRIVER: "disk",
        SDL_AUDIO_DISK_OUTPUT_FILE: diskOut,
      },
    });
    expect(child.status).toBe(0);
    expect(child.stdout.trim()).toBe("gc-cleanup-ok");
  }, 30_000);

  test("openWindow, 2D ops, blitRgba (with byteOffset), SDL3 event normalization/routing, and audio+video refcounting work under dummy driver", async () => {
    const dir = makeTempDir("triad-5b2-sdl-win-");
    const sdl = mustOk(loadSdl(), "loadSdl for display");

    // Compile a tiny test helper linked against libSDL3 to push real SDL_Event structs for pollEvents verification
    const helperC = join(dir, "push_helper.c");
    const helperNode = join(dir, "push_helper.node");
    writeFileSync(
      helperC,
      `#include <node_api.h>
#include <SDL3/SDL.h>
#include <stdint.h>
#include <string.h>

static napi_value n_window_ids(napi_env env, napi_callback_info info) {
  (void)info;
  int count = 0;
  SDL_Window **wins = SDL_GetWindows(&count);
  napi_value obj;
  napi_create_object(env, &obj);
  for (int i = 0; i < count; i++) {
    const char *title = SDL_GetWindowTitle(wins[i]);
    if (title) {
      napi_value v;
      napi_create_uint32(env, SDL_GetWindowID(wins[i]), &v);
      napi_set_named_property(env, obj, title, v);
    }
  }
  if (wins) SDL_free(wins);
  return obj;
}

static napi_value n_window_resizable(napi_env env, napi_callback_info info) {
  (void)info;
  int count = 0;
  SDL_Window **wins = SDL_GetWindows(&count);
  napi_value obj;
  napi_create_object(env, &obj);
  for (int i = 0; i < count; i++) {
    const char *title = SDL_GetWindowTitle(wins[i]);
    if (title) {
      napi_value v;
      napi_get_boolean(env, (SDL_GetWindowFlags(wins[i]) & SDL_WINDOW_RESIZABLE) != 0, &v);
      napi_set_named_property(env, obj, title, v);
    }
  }
  if (wins) SDL_free(wins);
  return obj;
}

static napi_value n_push_suite(napi_env env, napi_callback_info info) {
  size_t argc = 2; napi_value argv[2];
  napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
  uint32_t w1 = 0, w2 = 0;
  napi_get_value_uint32(env, argv[0], &w1);
  napi_get_value_uint32(env, argv[1], &w2);

  SDL_Event ev;
  // 1. KeyDown Space, Return->Enter, Arrows, 'a' -> 'a' + modifiers
  SDL_Keycode keys[] = { SDLK_SPACE, SDLK_RETURN, SDLK_UP, SDLK_DOWN, SDLK_LEFT, SDLK_RIGHT, 'a' };
  for (size_t i = 0; i < sizeof(keys)/sizeof(keys[0]); i++) {
    memset(&ev, 0, sizeof(ev));
    ev.type = SDL_EVENT_KEY_DOWN;
    ev.key.windowID = w1;
    ev.key.key = keys[i];
    ev.key.down = true;
    ev.key.repeat = (i == 0);
    ev.key.mod = (i == 6) ? (SDL_KMOD_LSHIFT | SDL_KMOD_LCTRL | SDL_KMOD_LALT) : 0;
    SDL_PushEvent(&ev);
  }
  // 2. KeyUp on w2
  memset(&ev, 0, sizeof(ev));
  ev.type = SDL_EVENT_KEY_UP;
  ev.key.windowID = w2;
  ev.key.key = 'b';
  ev.key.down = false;
  SDL_PushEvent(&ev);

  // 3. Mouse motion LMASK|RMASK|MMASK -> 1|2|4 = 7
  memset(&ev, 0, sizeof(ev));
  ev.type = SDL_EVENT_MOUSE_MOTION;
  ev.motion.windowID = w1;
  ev.motion.x = 12.5f;
  ev.motion.y = 34.5f;
  ev.motion.state = SDL_BUTTON_LMASK | SDL_BUTTON_RMASK | SDL_BUTTON_MMASK;
  SDL_PushEvent(&ev);

  // 4. Mouse buttons LEFT->0, MIDDLE->1, RIGHT->2
  Uint8 btns[] = { SDL_BUTTON_LEFT, SDL_BUTTON_MIDDLE, SDL_BUTTON_RIGHT };
  for (size_t i = 0; i < 3; i++) {
    memset(&ev, 0, sizeof(ev));
    ev.type = (i == 2) ? SDL_EVENT_MOUSE_BUTTON_UP : SDL_EVENT_MOUSE_BUTTON_DOWN;
    ev.button.windowID = w1;
    ev.button.button = btns[i];
    ev.button.down = (i != 2);
    ev.button.x = (float)(10 + i);
    ev.button.y = (float)(20 + i);
    SDL_PushEvent(&ev);
  }

  // 5. Mouse wheel normal + flipped
  memset(&ev, 0, sizeof(ev));
  ev.type = SDL_EVENT_MOUSE_WHEEL;
  ev.wheel.windowID = w1;
  ev.wheel.x = 1.0f;
  ev.wheel.y = 2.0f;
  ev.wheel.direction = SDL_MOUSEWHEEL_NORMAL;
  ev.wheel.mouse_x = 50.0f;
  ev.wheel.mouse_y = 60.0f;
  SDL_PushEvent(&ev);

  memset(&ev, 0, sizeof(ev));
  ev.type = SDL_EVENT_MOUSE_WHEEL;
  ev.wheel.windowID = w1;
  ev.wheel.x = 1.0f;
  ev.wheel.y = 2.0f;
  ev.wheel.direction = SDL_MOUSEWHEEL_FLIPPED;
  ev.wheel.mouse_x = 51.0f;
  ev.wheel.mouse_y = 61.0f;
  SDL_PushEvent(&ev);

  // 6. Window close on w2 only + resize on w2 + textInput on w1 + SDL_EVENT_QUIT broadcast to both
  memset(&ev, 0, sizeof(ev));
  ev.type = SDL_EVENT_WINDOW_RESIZED;
  ev.window.windowID = w2;
  ev.window.data1 = 320;
  ev.window.data2 = 240;
  SDL_PushEvent(&ev);

  static char text_buf[64] = "Hello \\xE6\\x97\\xA5\\xE6\\x9C\\xAC\\xE8\\xAA\\x9E";
  memcpy(text_buf, "Hello \\xE6\\x97\\xA5\\xE6\\x9C\\xAC\\xE8\\xAA\\x9E", sizeof("Hello \\xE6\\x97\\xA5\\xE6\\x9C\\xAC\\xE8\\xAA\\x9E"));
  memset(&ev, 0, sizeof(ev));
  ev.type = SDL_EVENT_TEXT_INPUT;
  ev.text.windowID = w1;
  ev.text.text = text_buf;
  SDL_PushEvent(&ev);

  memset(&ev, 0, sizeof(ev));
  ev.type = SDL_EVENT_WINDOW_CLOSE_REQUESTED;
  ev.window.windowID = w2;
  SDL_PushEvent(&ev);

  memset(&ev, 0, sizeof(ev));
  ev.type = SDL_EVENT_QUIT;
  SDL_PushEvent(&ev);

  napi_value undef; napi_get_undefined(env, &undef); return undef;
}

NAPI_MODULE_INIT() {
  napi_value f;
  napi_create_function(env, "windowIds", NAPI_AUTO_LENGTH, n_window_ids, NULL, &f);
  napi_set_named_property(env, exports, "windowIds", f);
  napi_create_function(env, "windowResizable", NAPI_AUTO_LENGTH, n_window_resizable, NULL, &f);
  napi_set_named_property(env, exports, "windowResizable", f);
  napi_create_function(env, "pushSuite", NAPI_AUTO_LENGTH, n_push_suite, NULL, &f);
  napi_set_named_property(env, exports, "pushSuite", f);
  return exports;
}
`,
      "utf8",
    );
    const sdlCflags = [...pkgConfigCflags("sdl3")];
    const sdlLibs = [...pkgConfigLibs("sdl3")];
    compileTestNodeAddon({
      srcPath: helperC,
      outPath: helperNode,
      extraCflags: sdlCflags,
      extraLdflags: sdlLibs,
    });
    const helperMod = {
      exports: {} as {
        windowIds(): Record<string, number>;
        windowResizable(): Record<string, boolean>;
        pushSuite(w1: number, w2: number): void;
      },
    };
    process.dlopen(helperMod, helperNode);

    const prevV = process.env.SDL_VIDEODRIVER;
    const prevA = process.env.SDL_AUDIO_DRIVER;
    const prevF = process.env.SDL_AUDIO_DISK_OUTPUT_FILE;
    process.env.SDL_VIDEODRIVER = "dummy";
    process.env.SDL_AUDIO_DRIVER = "disk";
    process.env.SDL_AUDIO_DISK_OUTPUT_FILE = join(dir, "combo.raw");

    try {
      // Invalid dimensions / non-boolean resizable -> EINVAL
      for (const [w, h] of [
        [0, 10],
        [10, 0],
        [-5, 10],
        [16385, 10],
        [10, 16385],
        [10.5, 10],
        [Number.NaN, 10],
      ] as const) {
        const bad = sdl.openWindow("Bad", w, h);
        expect(bad.kind).toBe("err");
        if (bad.kind === "err") expect(bad.error.code).toBe("EINVAL");
      }
      const badResizeFlag = sdl.openWindow("BadFlag", 64, 48, "yes" as unknown as boolean);
      expect(badResizeFlag.kind).toBe("err");
      if (badResizeFlag.kind === "err") expect(badResizeFlag.error.code).toBe("EINVAL");

      const w1: SdlWindowHandle = mustOk(sdl.openWindow("Win1", 64, 48), "openWindow w1");
      const w2: SdlWindowHandle = mustOk(sdl.openWindow("Win2", 64, 48, true), "openWindow w2");
      expect(helperMod.exports.windowResizable()).toEqual({ Win1: false, Win2: true });

      // Draw ops + blitRgba with non-zero byteOffset subarray + undersized guard
      sdl.clear(w1, 10, 20, 30, 255);
      sdl.fillRect(w1, 2, 3, 10, 12, 255, 0, 0, 200);
      sdl.strokeRect(w1, 4, 5, 12, 14, 0, 255, 0, 255);
      sdl.drawLine(w1, 0, 0, 63, 47, 0, 0, 255, 255);
      sdl.drawText(w1, 4, 4, "hello sdl3", 255, 255, 255, 255);
      // Long text (> 255 bytes) exercises heap fallback path in n_draw_text
      sdl.drawText(w1, 4, 14, "A".repeat(320), 255, 255, 255, 255);
      const backing = new Uint8Array(32);
      backing.fill(0x7f);
      const subPixels = backing.subarray(8, 8 + 16); // 2x2 RGBA with byteOffset = 8
      expect(subPixels.byteOffset).toBe(8);
      sdl.blitRgba(w1, subPixels, 2, 2, 8, 8, 16, 16);
      // Varying sprite sizes exercise high-water GPU texture growth & sub-rect reuse
      sdl.blitRgba(w1, new Uint8Array(8 * 4 * 4).fill(0xaa), 8, 4, 0, 0, 8, 4);
      sdl.blitRgba(w1, new Uint8Array(4 * 8 * 4).fill(0xbb), 4, 8, 8, 0, 4, 8);
      sdl.blitRgba(w1, subPixels, 2, 2, 16, 0, 4, 4);
      sdl.blitRgba(w1, subPixels.subarray(0, 8), 2, 2, 8, 8, 16, 16); // too small -> safe no-op
      sdl.present(w1);
      sdl.present(w2);
      await sdl.yieldTick();

      // Drain initial dummy-driver window events
      sdl.pollEvents(w1);
      sdl.pollEvents(w2);

      const ids = helperMod.exports.windowIds();
      expect(ids["Win1"]).toBeGreaterThan(0);
      expect(ids["Win2"]).toBeGreaterThan(0);
      helperMod.exports.pushSuite(ids["Win1"]!, ids["Win2"]!);

      // Poll w2 first so pump_events_locked() runs before w1 drains queued textInput (verifies UTF-8 copy lifetime).
      const ev2 = sdl.pollEvents(w2);
      const ev1 = sdl.pollEvents(w1);

      const keyEvents1 = ev1.filter(
        (e): e is Extract<SdlRawEvent, { readonly kind: "keyDown" }> => e.kind === "keyDown",
      );
      expect(keyEvents1.map((k) => k.key)).toEqual([
        "Space",
        "Enter",
        "ArrowUp",
        "ArrowDown",
        "ArrowLeft",
        "ArrowRight",
        "a",
      ]);
      expect(keyEvents1[0]!.repeat).toBe(true);
      expect(keyEvents1[1]!.repeat).toBe(false);
      expect(keyEvents1[6]!.shift).toBe(true);
      expect(keyEvents1[6]!.ctrl).toBe(true);
      expect(keyEvents1[6]!.alt).toBe(true);

      const move1 = ev1.find((e) => e.kind === "pointerMove");
      expect(move1).toEqual({ kind: "pointerMove", x: 12.5, y: 34.5, buttons: 7 });

      const btns1 = ev1.filter((e) => e.kind === "pointerDown" || e.kind === "pointerUp");
      expect(btns1).toEqual([
        { kind: "pointerDown", x: 10, y: 20, button: 0 },
        { kind: "pointerDown", x: 11, y: 21, button: 1 },
        { kind: "pointerUp", x: 12, y: 22, button: 2 },
      ]);

      const wheels1 = ev1.filter((e) => e.kind === "wheel");
      expect(wheels1).toEqual([
        { kind: "wheel", x: 50, y: 60, dx: 1, dy: -2 },
        { kind: "wheel", x: 51, y: 61, dx: -1, dy: 2 },
      ]);

      // SDL_EVENT_QUIT broadcast to w1 and w2; SDL_EVENT_WINDOW_CLOSE_REQUESTED + RESIZED on w2; TEXT_INPUT on w1
      expect(ev1.filter((e) => e.kind === "textInput")).toEqual([
        { kind: "textInput", text: "Hello 日本語" },
      ]);
      expect(ev1.filter((e) => e.kind === "close")).toHaveLength(1);
      expect(ev2.filter((e) => e.kind === "resize")).toEqual([
        { kind: "resize", width: 320, height: 240 },
      ]);
      expect(ev2.filter((e) => e.kind === "keyUp")).toEqual([
        { kind: "keyUp", key: "b", shift: false, ctrl: false, alt: false },
      ]);
      expect(ev2.filter((e) => e.kind === "close")).toHaveLength(2);

      // Clipboard round-trip (short UTF-8 + heap fallback > 256 bytes + invalid arg)
      expect(sdl.setClipboardText(w1, "Copy 日本語")).toEqual({ kind: "ok", value: undefined });
      expect(sdl.getClipboardText(w1)).toEqual({ kind: "ok", value: "Copy 日本語" });
      const longClip = "Z".repeat(320);
      expect(sdl.setClipboardText(w1, longClip)).toEqual({ kind: "ok", value: undefined });
      expect(sdl.getClipboardText(w1)).toEqual({ kind: "ok", value: longClip });
      const badClip = sdl.setClipboardText(w1, 123 as unknown as string);
      expect(badClip.kind).toBe("err");
      if (badClip.kind === "err") expect(badClip.error.code).toBe("EINVAL");

      // Simultaneous audio + video refcounting: compile simple dsp, open audio alongside open windows
      const dspFile = join(dir, "combo_dsp.ts");
      writeFileSync(
        dspFile,
        `import { f32, rtAudioKernel, usize, type Mut, type Slice } from "@kw4r3n/triad-core";
function r(v: f32, out: Mut<Slice<f32>>, frames: usize): void {
  "use rt";
  for (let i: usize = 0; i < frames; i += 1) out.set(i, v);
}
export const k = rtAudioKernel(r);
`,
        "utf8",
      );
      const { addon: dspAddon, ir } = compileTriadNapiAddon(dir, "combo_dsp", dspFile);
      const inst = dspAddon.createInstance({ trap }) as Record<string, unknown> & {
        [RT_KERNEL_SYMBOL]: (id: string) => RtAudioKernel<number>;
      };
      const kernel = inst[RT_KERNEL_SYMBOL](ir.rtAudioKernels![0]!.id);
      const box = kernel.init(0.1);
      const a1 = mustOk(sdl.openAudio(48000, 1, box, box.boxPtr, box.renderCAddr), "openAudio combo");
      expect(sdl.resumeAudio(a1)).toEqual({ kind: "ok", value: undefined });

      // Close audio while windows are still open -> video keeps working
      sdl.closeAudio(a1);
      box.dispose();
      sdl.clear(w1, 1, 2, 3, 255);
      sdl.present(w1);

      // Close both windows -> both refcounts reach 0 -> SDL_Quit() runs cleanly
      sdl.closeWindow(w1);
      sdl.closeWindow(w1); // idempotent
      expect(sdl.pollEvents(w1)).toEqual([]);
      const closedClipGet = sdl.getClipboardText(w1);
      expect(closedClipGet.kind).toBe("err");
      if (closedClipGet.kind === "err") expect(closedClipGet.error.code).toBe("EINVAL");
      const closedClipSet = sdl.setClipboardText(w1, "after close");
      expect(closedClipSet.kind).toBe("err");
      if (closedClipSet.kind === "err") expect(closedClipSet.error.code).toBe("EINVAL");
      sdl.clear(w1, 0, 0, 0, 0); // post-close safe no-op
      sdl.closeWindow(w2);

      // Re-open window after full SDL_Quit() to verify clean re-initialization
      const w3 = mustOk(sdl.openWindow("Reopened", 32, 32), "reopen window after SDL_Quit");
      sdl.clear(w3, 5, 6, 7, 255);
      sdl.present(w3);
      sdl.closeWindow(w3);

      // Refcount rollback on SDL open failures (subsequent valid open still works cleanly)
      process.env.SDL_VIDEODRIVER = "nonexistent_triad_video_driver";
      const badWin = sdl.openWindow("FailWin", 32, 32);
      expect(badWin.kind).toBe("err");
      if (badWin.kind === "err") expect(badWin.error.code).toBe("EIO");
      process.env.SDL_VIDEODRIVER = "dummy";
      const w4 = mustOk(sdl.openWindow("AfterVideoErr", 32, 32), "openWindow after video error");
      sdl.closeWindow(w4);

      process.env.SDL_AUDIO_DRIVER = "nonexistent_triad_audio_driver";
      const box2 = kernel.init(0.2);
      const badAud = sdl.openAudio(48000, 1, box2, box2.boxPtr, box2.renderCAddr);
      expect(badAud.kind).toBe("err");
      if (badAud.kind === "err") expect(badAud.error.code).toBe("EIO");
      box2.dispose();
      process.env.SDL_AUDIO_DRIVER = "disk";
      const box3 = kernel.init(0.2);
      const a2 = mustOk(sdl.openAudio(48000, 1, box3, box3.boxPtr, box3.renderCAddr), "openAudio after audio error");
      sdl.closeAudio(a2);
      box3.dispose();
    } finally {
      if (prevV === undefined) delete process.env.SDL_VIDEODRIVER;
      else process.env.SDL_VIDEODRIVER = prevV;
      if (prevA === undefined) delete process.env.SDL_AUDIO_DRIVER;
      else process.env.SDL_AUDIO_DRIVER = prevA;
      if (prevF === undefined) delete process.env.SDL_AUDIO_DISK_OUTPUT_FILE;
      else process.env.SDL_AUDIO_DISK_OUTPUT_FILE = prevF;
    }
  }, 30_000);

  test("esbuild bundles packages/sdl/src/index.ts into a single-file app.js using embedded C source", async () => {
    const dir = makeTempDir("triad-5b2-sdl-esbuild-");
    const entry = join(dir, "entry.ts");
    const bundleOut = join(dir, "app.js");
    writeFileSync(
      entry,
      `import { loadSdl } from ${JSON.stringify(join(SDL_PKG_DIR, "src", "index.ts"))};
const res = loadSdl({ cacheDir: process.env.TEST_CACHE_DIR });
if (res.kind === "err") {
  console.error(res.error);
  process.exit(1);
}
const w = res.value.openWindow("Bundled", 32, 32);
if (w.kind === "err") {
  console.error(w.error);
  process.exit(1);
}
res.value.closeWindow(w.value);
console.log("esbuild-sdl-ok");
`,
      "utf8",
    );
    const { build } = await import("esbuild");
    await build({
      entryPoints: [entry],
      outfile: bundleOut,
      bundle: true,
      format: "esm",
      platform: "node",
      target: "node24",
    });
    const cacheDir = makePrivateCache(dir, "esbuild-cache");
    const runRes = spawnSync(process.execPath, [bundleOut], {
      encoding: "utf8",
      env: {
        ...process.env,
        TEST_CACHE_DIR: cacheDir,
        SDL_VIDEODRIVER: "dummy",
      },
    });
    expect(runRes.status).toBe(0);
    expect(runRes.stdout.trim()).toBe("esbuild-sdl-ok");
  }, 30_000);

  test("Audit regression (#3): SDL closing window invalidates child textures and rejects cross-window texture ops", () => {
    const dir = makeTempDir("triad-5b2-sdl-tex-");
    const cSrc = join(dir, "tex_guard.c");
    const bin = join(dir, process.platform === "win32" ? "tex_guard.exe" : "tex_guard");
    const shimDir = join(SDL_PKG_DIR, "src");
    const shimC = join(shimDir, "sdl_native_shim.c");
    writeFileSync(
      cSrc,
      `#include <assert.h>
#include <stddef.h>
#include "sdl_native_shim.h"

int main(void) {
  const uint8_t n1[] = "W1";
  const uint8_t n2[] = "W2";
  TS_SdlOpenWindowRes r1 = ts_sdl_open_window(n1, 2u, 32, 32, 0u);
  TS_SdlOpenWindowRes r2 = ts_sdl_open_window(n2, 2u, 32, 32, 0u);
  assert(r1.code == TS_SDL_OK && r1.win != NULL);
  assert(r2.code == TS_SDL_OK && r2.win != NULL);

  TS_SdlCreateTextureRes tr = ts_sdl_create_texture(r1.win, 8, 8, TS_SDL_TEX_TARGET);
  assert(tr.code == TS_SDL_OK && tr.tex != NULL);

  /* Cross-window target / render must reject mismatched owner window */
  assert(ts_sdl_set_render_target(r2.win, tr.tex) == TS_SDL_ERR_INVALID_ARG);
  assert(ts_sdl_render_texture(r2.win, tr.tex, 0, 0, 8, 8, 0, 0, 8, 8, false) == TS_SDL_ERR_INVALID_ARG);

  /* Closing w1 invalidates live child texture safely without UAF */
  ts_sdl_close_window(r1.win);
  uint8_t px[16] = {0};
  assert(ts_sdl_update_texture(tr.tex, 0, 0, 2, 2, px, 16u, 8) == TS_SDL_ERR_INVALID_ARG);
  assert(ts_sdl_set_render_target(r2.win, tr.tex) == TS_SDL_ERR_INVALID_ARG);
  assert(ts_sdl_render_texture(r2.win, tr.tex, 0, 0, 8, 8, 0, 0, 8, 8, false) == TS_SDL_ERR_INVALID_ARG);
  ts_sdl_destroy_texture(tr.tex);

  ts_sdl_close_window(r2.win);
  return 0;
}
`,
      "utf8",
    );
    const sdlCflags = pkgConfigCflags("sdl3");
    const sdlLdflags = pkgConfigLibs("sdl3");
    execFileSync(
      process.env.CC || (process.platform === "win32" ? "clang" : "cc"),
      ["-std=gnu11", "-O2", `-I${shimDir}`, ...sdlCflags, cSrc, shimC, "-o", bin, ...sdlLdflags],
      { stdio: "pipe" },
    );
    const runRes = spawnSync(bin, [], {
      encoding: "utf8",
      env: { ...process.env, SDL_VIDEODRIVER: "dummy" },
    });
    expect(runRes.status).toBe(0);
  }, 30_000);
});
