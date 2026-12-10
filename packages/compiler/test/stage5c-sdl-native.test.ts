import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, test } from "vitest";
import {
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
const SDL_NATIVE_ENTRY = resolve(REPO_ROOT, "packages/sdl/src/native.ts");
const { getSession, makeTempDir } = useSharedTsSession("triad-5c-sdl-native-");

let cachedHasSdl3: boolean | undefined;
function hasSdl3(): boolean {
  if (cachedHasSdl3 === undefined) {
    cachedHasSdl3 = spawnSync("pkg-config", ["--exists", "sdl3"], { stdio: "ignore" }).status === 0;
  }
  return cachedHasSdl3;
}

function writeSdlNativeConfig(dir: string): string {
  return writeStrictConfig(dir, {
    module: "ESNext",
    moduleResolution: "Bundler",
    paths: {
      "@kw4r3n/triad-core": [CORE_ENTRY],
      "@kw4r3n/triad-std/native": [STD_NATIVE_ENTRY],
      "@kw4r3n/triad-sdl/native": [SDL_NATIVE_ENTRY],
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

describe("Phase 3: @kw4r3n/triad-sdl/native", () => {
  test("packages/sdl/src/native.ts passes triad check and Z3 proof with 0 diagnostics", async () => {
    const cfgDir = makeTempDir("triad-5c-sdl-self-");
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
          include: [SDL_NATIVE_ENTRY],
        },
        null,
        2,
      ),
      "utf8",
    );

    const chk = checkFile(SDL_NATIVE_ENTRY, { session: getSession(), tsconfigPath: cfg });
    expect(chk.diagnostics).toEqual([]);

    const proved = await proveFile(SDL_NATIVE_ENTRY, {
      session: getSession(),
      tsconfigPath: cfg,
      cache: false,
    });
    expect(proved.diagnostics).toEqual([]);
    expect(proved.summary.failed).toBe(0);
    expect(proved.summary.unknown).toBe(0);
    expect(proved.summary.timeout).toBe(0);
  }, 30_000);

  test("bundled subpath resolution + stock tsc + Wasm E4009 rejection", async () => {
    const soloDir = makeTempDir("triad-5c-sdl-solo-");
    const bundledPaths = listBundledTriadTypePaths(soloDir);
    expect(bundledPaths["@kw4r3n/triad-sdl/native"]).toEqual([SDL_NATIVE_ENTRY]);
    expect(resolveExternalPackageEntry("@kw4r3n/triad-sdl/native", soloDir, "runtime")).toBe(
      SDL_NATIVE_ENTRY,
    );

    const projDir = makeTempDir("triad-5c-sdl-unit-");
    const cfgPath = writeSdlNativeConfig(projDir);
    const unitFile = join(projDir, "sdl_native_unit.ts");
    writeFileSync(
      unitFile,
      `import { i32, test, u32 } from "@kw4r3n/triad-core";
import {
  SDL_MOD_ALT,
  SDL_MOD_CTRL,
  SDL_MOD_GUI,
  SDL_MOD_SHIFT,
  defaultWindowOptions,
  hasMod,
  openWindow,
} from "@kw4r3n/triad-sdl/native";

test("sdl/native modifier helpers", (t) => {
  const opts = defaultWindowOptions(i32(800), i32(600));
  t.eq(opts.width, i32(800));
  t.eq(opts.resizable, true);
  t.eq(opts.highPixelDensity, true);
  const mask = SDL_MOD_SHIFT | SDL_MOD_CTRL;
  t.eq(hasMod(mask, SDL_MOD_SHIFT), true);
  t.eq(hasMod(mask, SDL_MOD_CTRL), true);
  t.eq(hasMod(mask, SDL_MOD_ALT), false);
  t.eq(hasMod(SDL_MOD_GUI, SDL_MOD_GUI), true);
  void openWindow;
  void u32;
});
`,
      "utf8",
    );

    // Stock tsc --noEmit accepts consumer code without workspace tsconfig overrides beyond paths
    expect(
      execFileSync(process.execPath, [TSC_BIN, "-p", cfgPath], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      }),
    ).toBe("");

    // Wasm backend rejects because @kw4r3n/triad-sdl/native uses C FFI (E4009)
    const wasmAttempt = await runTestFile(unitFile, { backend: "wasm", session: getSession() });
    expect(wasmAttempt.diagnostics.some((d) => d.code === "E4009")).toBe(true);
  }, 30_000);

  test.runIf(hasSdl3())(
    "standalone native app (--release --strict) without user unsafe: window, IME, textures, clipping, clipboard, raw ptrs, wake",
    async () => {
      const dir = makeTempDir("triad-5c-sdl-app-");
      writeSdlNativeConfig(dir);
      const appFile = join(dir, "app.ts");
      writeFileSync(
        appFile,
        `import {
  Resource, Vec, bytes, f32, i32, i64, u32, u64, u8, usize,
  type Alloc, type Ffi, type Ref, type Slice, type i32 as I32, type u8 as U8,
} from "@kw4r3n/triad-core";
import { bytesEqual } from "@kw4r3n/triad-std/native";
import {
  SDL_MOD_ALT,
  SDL_MOD_CAPS,
  SDL_MOD_CTRL,
  SDL_MOD_GUI,
  SDL_MOD_LALT,
  SDL_MOD_MODE,
  SDL_MOD_NUM,
  SDL_MOD_RALT,
  SDL_MOD_SHIFT,
  captureMouse,
  clear,
  clearClipRect,
  clearComposition,
  closeWindow,
  createTexture,
  defaultWindowOptions,
  destroyTexture,
  drawLine,
  drawRoundedPanel,
  fillRect,
  fillRoundedRect,
  getClipboardText,
  getDisplayScale,
  getWindowPixelSize,
  getWindowSize,
  hasMod,
  isTextInputActive,
  openWindow,
  pollEvent,
  present,
  pushWakeEvent,
  rawRendererPtr,
  rawTexturePtr,
  rawWindowPtr,
  renderTexture,
  renderTextureFull,
  resetRenderTarget,
  setClipRect,
  setClipboardText,
  setDrawBlendMode,
  setRenderTarget,
  setSystemCursor,
  setTextInputArea,
  setTextureBlendMode,
  setTextureScaleMode,
  setWindowMinimumSize,
  setWindowSize,
  setWindowTitle,
  startTextInput,
  stopTextInput,
  strokeRect,
  updateTexture,
  updateTextureRect,
  waitEventTimeout,
  wakeEventType,
} from "@kw4r3n/triad-sdl/native";

export function main(alloc: Alloc, ffi: Ffi, _args: Ref<Slice<U8>>): I32 {
  "use owned";
  // Modifier helpers ("use rt")
  const mods = SDL_MOD_SHIFT | SDL_MOD_GUI;
  if (!hasMod(mods, SDL_MOD_SHIFT) || !hasMod(mods, SDL_MOD_GUI) || hasMod(mods, SDL_MOD_CTRL) || hasMod(mods, SDL_MOD_ALT) || hasMod(mods, SDL_MOD_CAPS) || hasMod(mods, SDL_MOD_NUM)) {
    return i32(10);
  }
  const mods2 = SDL_MOD_CTRL | SDL_MOD_ALT;
  if (!hasMod(mods2, SDL_MOD_CTRL) || !hasMod(mods2, SDL_MOD_ALT) || hasMod(mods2, SDL_MOD_LALT) || hasMod(mods2, SDL_MOD_RALT) || hasMod(mods2, SDL_MOD_MODE)) return i32(11);
  const mods3 = SDL_MOD_LALT | SDL_MOD_RALT | SDL_MOD_MODE;
  if (!hasMod(mods3, SDL_MOD_LALT) || !hasMod(mods3, SDL_MOD_RALT) || !hasMod(mods3, SDL_MOD_MODE)) return i32(11);

  const baseOpts = defaultWindowOptions(i32(640), i32(480));
  const opts = {
    width: baseOpts.width,
    height: baseOpts.height,
    resizable: baseOpts.resizable,
    highPixelDensity: baseOpts.highPixelDensity,
    transparent: true,
    borderless: false,
    hidden: true,
  };
  const winOpen = openWindow(ffi, bytes("Rhifill Native Smoke"), opts);
  if (winOpen.kind === "err") return i32(12);
  using winRes = Resource.ownWith(winOpen.value, ffi, closeWindow);

  if (wakeEventType(ffi) === u32(0)) return i32(13);

  const sz = getWindowSize(ffi, winRes.borrow());
  if (sz.width <= i32(0) || sz.height <= i32(0)) return i32(14);
  const pxSz = getWindowPixelSize(ffi, winRes.borrow());
  if (pxSz.width <= i32(0) || pxSz.height <= i32(0)) return i32(15);
  const scale = getDisplayScale(ffi, winRes.borrow());
  if (scale <= f32(0)) return i32(16);

  if (setWindowTitle(ffi, winRes.borrow(), bytes("Updated Title")).kind === "err") return i32(17);
  if (setWindowMinimumSize(ffi, winRes.borrow(), i32(320), i32(200)).kind === "err") return i32(18);
  if (setWindowSize(ffi, winRes.borrow(), i32(800), i32(500)).kind === "err") return i32(18);
  const capOn = captureMouse(ffi, true);
  if (capOn.kind === "err" && capOn.error.code !== "sdl") return i32(19);
  const capOff = captureMouse(ffi, false);
  if (capOff.kind === "err" && capOff.error.code !== "sdl") return i32(19);
  const c1 = setSystemCursor(ffi, winRes.borrow(), "text");
  if (c1.kind === "err" && c1.error.code !== "sdl") return i32(19);
  const c2 = setSystemCursor(ffi, winRes.borrow(), "ew_resize");
  if (c2.kind === "err" && c2.error.code !== "sdl") return i32(20);
  const c3 = setSystemCursor(ffi, winRes.borrow(), "default");
  if (c3.kind === "err" && c3.error.code !== "sdl") return i32(21);

  // Raw pointer escape hatches for C drawing layers
  if (rawWindowPtr(ffi, winRes.borrow()) === u64(0n)) return i32(22);
  if (rawRendererPtr(ffi, winRes.borrow()) === u64(0n)) return i32(23);

  // IME text input lifecycle
  if (startTextInput(ffi, winRes.borrow()).kind === "err") return i32(24);
  if (!isTextInputActive(ffi, winRes.borrow())) return i32(25);
  if (setTextInputArea(ffi, winRes.borrow(), i32(16), i32(32), i32(120), i32(24), i32(12)).kind === "err") {
    return i32(26);
  }
  const clrComp = clearComposition(ffi, winRes.borrow());
  if (clrComp.kind === "err" && clrComp.error.code !== "sdl") return i32(26);
  if (stopTextInput(ffi, winRes.borrow()).kind === "err") return i32(27);
  if (isTextInputActive(ffi, winRes.borrow())) return i32(28);

  // Drain any initial window events before testing wake
  for (let i: i32 = i32(0); i < i32(32); i += i32(1)) {
    const drained = pollEvent(ffi, winRes.borrow());
    if (drained.kind === "none") break;
  }

  // Push a wake event and verify waitEventTimeout observes it
  if (pushWakeEvent(ffi, i32(42), i64(1234567890123n), i64(-77n)).kind === "err") return i32(29);
  let sawWake = false;
  for (let i: i32 = i32(0); i < i32(16); i += i32(1)) {
    const ev = waitEventTimeout(ffi, winRes.borrow(), i32(500));
    if (ev.kind === "wake") {
      if (ev.code !== i32(42) || ev.data1 !== i64(1234567890123n) || ev.data2 !== i64(-77n)) {
        return i32(30);
      }
      sawWake = true;
      break;
    }
    if (ev.kind === "none") break;
  }
  if (!sawWake) return i32(31);

  // Retained target texture + streaming texture rendering
  const rtRes = createTexture(ffi, winRes.borrow(), i32(128), i32(64), "target");
  if (rtRes.kind === "err") return i32(32);
  using rtTex = Resource.ownWith(rtRes.value, ffi, destroyTexture);
  if (rawTexturePtr(ffi, rtTex.borrow()) === u64(0n)) return i32(33);
  if (setTextureBlendMode(ffi, rtTex.borrow(), "blend").kind === "err") return i32(34);
  if (setTextureScaleMode(ffi, rtTex.borrow(), "linear").kind === "err") return i32(35);

  if (setRenderTarget(ffi, winRes.borrow(), rtTex.borrow()).kind === "err") return i32(36);
  if (clear(ffi, winRes.borrow(), { r: u8(20), g: u8(24), b: u8(30), a: u8(255) }).kind === "err") return i32(37);
  if (fillRect(ffi, winRes.borrow(), { x: f32(4), y: f32(4), w: f32(40), h: f32(20) }, { r: u8(255), g: u8(120), b: u8(0), a: u8(255) }).kind === "err") {
    return i32(38);
  }
  if (fillRoundedRect(ffi, winRes.borrow(), { x: f32(8), y: f32(8), w: f32(60), h: f32(24) }, f32(6), { r: u8(40), g: u8(140), b: u8(220), a: u8(255) }).kind === "err") {
    return i32(55);
  }
  if (drawRoundedPanel(ffi, winRes.borrow(), { x: f32(12), y: f32(12), w: f32(80), h: f32(32) }, f32(8), { r: u8(24), g: u8(28), b: u8(34), a: u8(255) }, { r: u8(70), g: u8(80), b: u8(90), a: u8(255) }).kind === "err") {
    return i32(56);
  }
  if (strokeRect(ffi, winRes.borrow(), { x: f32(2), y: f32(2), w: f32(44), h: f32(24) }, { r: u8(255), g: u8(255), b: u8(255), a: u8(255) }).kind === "err") {
    return i32(39);
  }
  if (drawLine(ffi, winRes.borrow(), f32(0), f32(0), f32(127), f32(63), { r: u8(80), g: u8(200), b: u8(255), a: u8(255) }).kind === "err") {
    return i32(40);
  }
  if (resetRenderTarget(ffi, winRes.borrow()).kind === "err") return i32(41);

  // Streaming atlas upload
  const stRes = createTexture(ffi, winRes.borrow(), i32(4), i32(4), "streaming");
  if (stRes.kind === "err") return i32(42);
  using stTex = Resource.ownWith(stRes.value, ffi, destroyTexture);
  const pixels = Vec.filled<U8>(alloc, usize(64), u8(255));
  if (updateTexture(ffi, stTex.borrow(), i32(4), i32(4), pixels, i32(16)).kind === "err") return i32(43);
  const subPixels = Vec.filled<U8>(alloc, usize(16), u8(128));
  if (updateTextureRect(ffi, stTex.borrow(), i32(1), i32(1), i32(2), i32(2), subPixels, i32(8)).kind === "err") {
    return i32(44);
  }

  // Composite onto backbuffer with clipping
  if (setDrawBlendMode(ffi, winRes.borrow(), "blend").kind === "err") return i32(45);
  if (clear(ffi, winRes.borrow(), { r: u8(10), g: u8(12), b: u8(16), a: u8(255) }).kind === "err") return i32(46);
  if (setClipRect(ffi, winRes.borrow(), i32(0), i32(0), i32(256), i32(256)).kind === "err") return i32(47);
  if (renderTextureFull(ffi, winRes.borrow(), rtTex.borrow(), f32(0), f32(0), f32(128), f32(64)).kind === "err") {
    return i32(48);
  }
  if (renderTexture(ffi, winRes.borrow(), stTex.borrow(), f32(0), f32(0), f32(4), f32(4), f32(140), f32(0), f32(32), f32(32)).kind === "err") {
    return i32(49);
  }
  if (clearClipRect(ffi, winRes.borrow()).kind === "err") return i32(50);
  if (present(ffi, winRes.borrow()).kind === "err") return i32(51);

  // Clipboard UTF-8 round-trip
  if (setClipboardText(ffi, bytes("クリップボード")).kind === "err") return i32(52);
  const clip = getClipboardText(alloc, ffi);
  if (clip.kind === "err") return i32(53);
  if (!bytesEqual(clip.value, bytes("クリップボード"))) return i32(54);

  return i32(0);
}
`,
        "utf8",
      );

      const built = await buildProject({
        entryFile: appFile,
        outDir: join(dir, "dist"),
        target: "native",
        mode: "app",
        release: true,
        strict: true,
        proveCache: false,
        session: getSession(),
      });
      expect(built.diagnostics).toEqual([]);
      expect(built.outputs).toHaveLength(1);

      const run = spawnSync(built.outputs[0]!, [], {
        cwd: dir,
        env: { ...process.env, SDL_VIDEO_DRIVER: "dummy" },
        encoding: "utf8",
      });
      expect(run.status, `stderr=${run.stderr}`).toBe(0);

      // CLI triad run --target=native works cleanly too
      const cliRun = runSubprocessCli(["run", "--target=native", "--json", appFile], dir, {
        ...process.env,
        SDL_VIDEO_DRIVER: "dummy",
      });
      expect(cliRun.status).toBe(0);
      const runObj = parseNdjson(cliRun.stdout).find((o) => o.kind === "run");
      expect(runObj?.exitCode).toBe(0);
    },
    60_000,
  );

  test.runIf(hasSdl3())(
    "background OS thread wake + synthetic keyDown / UTF-8 textInput / IME textEditing delivery",
    async () => {
      const dir = makeTempDir("triad-5c-sdl-events-");
      writeSdlNativeConfig(dir);

      const shimDir = join(dir, "test_shim");
      mkdirSync(shimDir, { recursive: true });
      writeFileSync(
        join(shimDir, "test_sdl_events.h"),
        `#pragma once
#include <stdint.h>

void test_sdl_spawn_wake(uint32_t wake_type, int32_t delay_ms, int32_t code, int64_t data1, int64_t data2);
void test_sdl_push_key_and_ime(void);
`,
        "utf8",
      );
      writeFileSync(
        join(shimDir, "test_sdl_events.c"),
        `#if defined(__linux__) && !defined(_GNU_SOURCE)
#define _GNU_SOURCE
#endif
#include "test_sdl_events.h"
#include <SDL3/SDL.h>
#include <stdlib.h>
#include <string.h>

typedef struct WakeArgs {
  uint32_t wake_type;
  int32_t delay_ms;
  int32_t code;
  int64_t data1;
  int64_t data2;
} WakeArgs;

static int SDLCALL wake_thread_fn(void *userdata) {
  WakeArgs *a = (WakeArgs *)userdata;
  if (a->delay_ms > 0) {
    SDL_Delay((Uint32)a->delay_ms);
  }
  SDL_Event ev;
  memset(&ev, 0, sizeof(ev));
  ev.type = a->wake_type;
  ev.user.code = a->code;
  ev.user.data1 = (void *)(intptr_t)a->data1;
  ev.user.data2 = (void *)(intptr_t)a->data2;
  SDL_PushEvent(&ev);
  free(a);
  return 0;
}

void test_sdl_spawn_wake(uint32_t wake_type, int32_t delay_ms, int32_t code, int64_t data1, int64_t data2) {
  WakeArgs *a = (WakeArgs *)malloc(sizeof(WakeArgs));
  if (!a) return;
  a->wake_type = wake_type;
  a->delay_ms = delay_ms;
  a->code = code;
  a->data1 = data1;
  a->data2 = data2;
  SDL_Thread *t = SDL_CreateThread(wake_thread_fn, "ts-test-wake", a);
  if (t) {
    SDL_DetachThread(t);
  } else {
    free(a);
  }
}

void test_sdl_push_key_and_ime(void) {
  SDL_Event k;
  memset(&k, 0, sizeof(k));
  k.type = SDL_EVENT_KEY_DOWN;
  k.key.scancode = SDL_SCANCODE_A;
  k.key.key = SDLK_A;
  k.key.mod = SDL_KMOD_LGUI;
  k.key.down = true;
  SDL_PushEvent(&k);

  SDL_Event edit;
  memset(&edit, 0, sizeof(edit));
  edit.type = SDL_EVENT_TEXT_EDITING;
  edit.edit.text = "\\xE3\\x81\\x8B\\xE3\\x81\\xAA"; /* "かな" */
  edit.edit.start = 0;
  edit.edit.length = 6;
  SDL_PushEvent(&edit);

  SDL_Event txt;
  memset(&txt, 0, sizeof(txt));
  txt.type = SDL_EVENT_TEXT_INPUT;
  txt.text.text = "\\xE6\\x97\\xA5\\xE6\\x9C\\xAC\\xE8\\xAA\\x9E"; /* "日本語" */
  SDL_PushEvent(&txt);
}
`,
        "utf8",
      );
      writeFileSync(
        join(shimDir, "test_sdl_events.c.d.ts"),
        `declare module "c:local:test_sdl_events.h:test_sdl_events.c:sdl3" {
  import type { Ffi, i32, i64, u32 } from "@kw4r3n/triad-core";
  export function test_sdl_spawn_wake(
    _ffi: Ffi,
    wake_type: u32,
    delay_ms: i32,
    code: i32,
    data1: i64,
    data2: i64,
  ): void;
  export function test_sdl_push_key_and_ime(_ffi: Ffi): void;
}
`,
        "utf8",
      );

      const appFile = join(dir, "app.ts");
      writeFileSync(
        appFile,
        `/// <reference path="./test_shim/test_sdl_events.c.d.ts" />
import {
  Resource, Vec, bytes, i32, i64, u32, u8, usize,
  type Alloc, type Ffi, type Ref, type Slice, type i32 as I32, type u8 as U8,
} from "@kw4r3n/triad-core";
import { bytesEqual } from "@kw4r3n/triad-std/native";
import {
  SDL_MOD_GUI,
  SDL_MOD_SHIFT,
  closeWindow,
  copyEventText,
  defaultWindowOptions,
  hasMod,
  openWindow,
  pollEvent,
  readEventText,
  waitEventTimeout,
  wakeEventType,
} from "@kw4r3n/triad-sdl/native";
import { test_sdl_push_key_and_ime, test_sdl_spawn_wake } from "c:local:test_sdl_events.h:test_sdl_events.c:sdl3";

function triggerTestEvents(ffi: Ffi, wakeType: u32): void {
  "use owned";
  "use unsafe";
  test_sdl_push_key_and_ime(ffi);
  test_sdl_spawn_wake(ffi, wakeType, i32(20), i32(99), i64(555n), i64(-999n));
}

export function main(alloc: Alloc, ffi: Ffi, _args: Ref<Slice<U8>>): I32 {
  "use owned";
  const opts = defaultWindowOptions(i32(320), i32(240));
  const winOpen = openWindow(ffi, bytes("Events Test"), opts);
  if (winOpen.kind === "err") return i32(10);
  using winRes = Resource.ownWith(winOpen.value, ffi, closeWindow);

  for (let i: i32 = i32(0); i < i32(32); i += i32(1)) {
    if (pollEvent(ffi, winRes.borrow()).kind === "none") break;
  }

  const wt = wakeEventType(ffi);
  triggerTestEvents(ffi, wt);

  let gotKey = false;
  let gotEdit = false;
  let gotInput = false;
  let gotWake = false;

  for (let i: i32 = i32(0); i < i32(32); i += i32(1)) {
    const ev = waitEventTimeout(ffi, winRes.borrow(), i32(2000));
    if (ev.kind === "keyDown") {
      if (ev.scancode !== u32(4) || ev.unshifted !== u32(97)) return i32(11);
      if (!hasMod(ev.mod, SDL_MOD_GUI) || hasMod(ev.mod, SDL_MOD_SHIFT)) return i32(12);
      gotKey = true;
    } else if (ev.kind === "textEditing") {
      if (ev.start !== i32(0) || ev.length !== i32(6) || ev.textLen !== u32(6)) return i32(13);
      const buf = Vec.filled<U8>(alloc, usize(16), u8(0));
      const copied = copyEventText(ffi, winRes.borrow(), buf);
      if (copied !== usize(6)) return i32(14);
      if (!bytesEqual(buf.borrowSlice(usize(0), copied), bytes("かな"))) return i32(15);
      gotEdit = true;
    } else if (ev.kind === "textInput") {
      if (ev.textLen !== u32(9)) return i32(16);
      const txt = readEventText(alloc, ffi, winRes.borrow(), ev.textLen);
      if (!bytesEqual(txt, bytes("日本語"))) return i32(17);
      gotInput = true;
    } else if (ev.kind === "wake") {
      if (ev.code !== i32(99) || ev.data1 !== i64(555n) || ev.data2 !== i64(-999n)) return i32(18);
      gotWake = true;
      break;
    } else if (ev.kind === "none") {
      break;
    }
  }

  if (!gotKey || !gotEdit || !gotInput || !gotWake) return i32(19);
  return i32(0);
}
`,
        "utf8",
      );

      const built = await buildProject({
        entryFile: appFile,
        outDir: join(dir, "dist"),
        target: "native",
        mode: "app",
        release: true,
        strict: true,
        proveCache: false,
        session: getSession(),
      });
      expect(built.diagnostics).toEqual([]);
      const run = spawnSync(built.outputs[0]!, [], {
        cwd: dir,
        env: { ...process.env, SDL_VIDEO_DRIVER: "dummy" },
        encoding: "utf8",
      });
      expect(run.status, `stderr=${run.stderr}`).toBe(0);
    },
    60_000,
  );
});
