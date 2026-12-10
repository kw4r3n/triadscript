import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, test } from "vitest";
import { Trap, trap, type Capability } from "@kw4r3n/triad-core";
import { createHostJs } from "@kw4r3n/triad-core/internal";
import {
  FakeDisplay,
  errorToIoError,
  normalizeDisplayColor,
  normalizeDisplayConfig,
  validateBlitRgba,
  type Display,
  type DisplayColor,
  type DisplayConfig,
  type DisplayEvent,
  type DisplaySurface,
  type FakeDisplaySurface,
} from "@kw4r3n/triad-display";
import { createSdlDisplay, type SdlDisplayOptions } from "@kw4r3n/triad-display/sdl";
import { createWebDisplay, type WebDisplayOptions } from "@kw4r3n/triad-display/web";
import { resetSdlCacheForTest } from "../../sdl/src/index.ts";
import {
  BUNDLED_CORE_ENTRY,
  buildProject,
  checkFile as rawCheckFile,
  runTestFile,
} from "../src/index.ts";
import {
  REPO_ROOT,
  expectTrapCode,
  getTestNodeIncludeDir,
  useSharedTsSession,
  writeStrictConfig,
} from "./helpers.ts";

const { getSession, makeTempDir } = useSharedTsSession("triad-5b2-display-");
const checkFile: typeof rawCheckFile = (file, opts) =>
  rawCheckFile(file, { session: getSession(), ...opts });

const DISPLAY_PKG_DIR = join(REPO_ROOT, "packages", "display");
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

function makePrivateCache(parentDir: string, name = "sdl-cache"): string {
  const cacheDir = join(parentDir, name);
  mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
  chmodSync(cacheDir, 0o700);
  return cacheDir;
}

function linkAllTriadPackages(projDir: string): void {
  const triadScope = join(projDir, "node_modules", "@kw4r3n");
  mkdirSync(triadScope, { recursive: true });
  for (const pkg of ["core", "std", "sdl", "display"] as const) {
    symlinkSync(join(REPO_ROOT, "packages", pkg), join(triadScope, `triad-${pkg}`), "dir");
  }
}

interface ListenerRecord {
  readonly type: string;
  readonly fn: (ev: unknown) => void;
  readonly options?: unknown;
}

function createMockEventTarget() {
  const listeners = new Map<string, ListenerRecord[]>();
  return {
    listeners,
    addEventListener(type: string, fn: (ev: unknown) => void, options?: unknown): void {
      const list = listeners.get(type) ?? [];
      list.push({ type, fn, options });
      listeners.set(type, list);
    },
    removeEventListener(type: string, fn: (ev: unknown) => void): void {
      const list = listeners.get(type);
      if (!list) return;
      const next = list.filter((rec) => rec.fn !== fn);
      if (next.length === 0) listeners.delete(type);
      else listeners.set(type, next);
    },
    dispatch(type: string, ev: unknown): void {
      const list = listeners.get(type);
      if (!list) return;
      for (const rec of [...list]) {
        rec.fn(ev);
      }
    },
    listenerCount(type?: string): number {
      if (type !== undefined) return listeners.get(type)?.length ?? 0;
      let total = 0;
      for (const list of listeners.values()) total += list.length;
      return total;
    },
  };
}

function createMockCanvasAndCtx(opts?: {
  readonly rect?: { readonly left: number; readonly top: number; readonly width: number; readonly height: number };
  readonly omitCreateImageData?: boolean;
  readonly ownerDocument?: unknown;
  readonly returnNullCtx?: boolean;
  readonly throwOnGetContext?: unknown;
}) {
  const ops: Array<{ readonly op: string; readonly args: readonly unknown[] }> = [];
  const target = createMockEventTarget();
  let removed = false;
  let focusCalls = 0;
  let capturedPointerId: number | undefined;
  let imageSmoothingEnabled: boolean | undefined = true;
  let smoothingHistory: Array<boolean | undefined> = [];

  const ctx = {
    fillStyle: "",
    strokeStyle: "",
    lineWidth: 1,
    font: "",
    textBaseline: "",
    textAlign: "",
    get imageSmoothingEnabled(): boolean | undefined {
      return imageSmoothingEnabled;
    },
    set imageSmoothingEnabled(v: boolean | undefined) {
      imageSmoothingEnabled = v;
      smoothingHistory.push(v);
    },
    clearRect(x: number, y: number, w: number, h: number): void {
      ops.push({ op: "clearRect", args: [x, y, w, h] });
    },
    fillRect(x: number, y: number, w: number, h: number): void {
      ops.push({ op: "fillRect", args: [x, y, w, h, ctx.fillStyle] });
    },
    strokeRect(x: number, y: number, w: number, h: number): void {
      ops.push({ op: "strokeRect", args: [x, y, w, h, ctx.strokeStyle, ctx.lineWidth] });
    },
    beginPath(): void {
      ops.push({ op: "beginPath", args: [] });
    },
    moveTo(x: number, y: number): void {
      ops.push({ op: "moveTo", args: [x, y] });
    },
    lineTo(x: number, y: number): void {
      ops.push({ op: "lineTo", args: [x, y] });
    },
    stroke(): void {
      ops.push({ op: "stroke", args: [ctx.strokeStyle, ctx.lineWidth] });
    },
    fillText(text: string, x: number, y: number): void {
      ops.push({
        op: "fillText",
        args: [text, x, y, ctx.fillStyle, ctx.font, ctx.textBaseline, ctx.textAlign],
      });
    },
    ...(opts?.omitCreateImageData
      ? {}
      : {
          createImageData(w: number, h: number) {
            ops.push({ op: "createImageData", args: [w, h] });
            return { width: w, height: h, data: new Uint8ClampedArray(w * h * 4) };
          },
        }),
    putImageData(imageData: { readonly width: number; readonly height: number; readonly data: Uint8ClampedArray }, dx: number, dy: number): void {
      ops.push({
        op: "putImageData",
        args: [imageData.width, imageData.height, Array.from(imageData.data), dx, dy],
      });
    },
    drawImage(image: unknown, dx: number, dy: number, dw: number, dh: number): void {
      ops.push({ op: "drawImage", args: [image, dx, dy, dw, dh, imageSmoothingEnabled] });
    },
  };

  const canvas = {
    id: "",
    tabIndex: -1,
    width: 0,
    height: 0,
    style: {} as Record<string, string>,
    ...(opts?.ownerDocument !== undefined ? { ownerDocument: opts.ownerDocument } : {}),
    getContext(kind: string) {
      if (kind !== "2d") return null;
      if (opts?.throwOnGetContext !== undefined) throw opts.throwOnGetContext;
      if (opts?.returnNullCtx) return null;
      return ctx;
    },
    getBoundingClientRect() {
      return opts?.rect ?? { left: 0, top: 0, width: canvas.width, height: canvas.height };
    },
    focus() {
      focusCalls += 1;
    },
    setPointerCapture(pointerId: number) {
      capturedPointerId = pointerId;
    },
    remove() {
      removed = true;
    },
    addEventListener: target.addEventListener,
    removeEventListener: target.removeEventListener,
  };

  return {
    canvas,
    ctx,
    target,
    ops,
    smoothingHistory,
    getRemoved: () => removed,
    getFocusCalls: () => focusCalls,
    getCapturedPointerId: () => capturedPointerId,
  };
}

afterEach(() => {
  resetSdlCacheForTest();
});

describe("Stage 5B2-3: @kw4r3n/triad-display core helpers, FakeDisplay, and FakeDisplaySurface", () => {
  test("errorToIoError, normalizeDisplayConfig, normalizeDisplayColor, and validateBlitRgba enforce contracts", () => {
    expect(errorToIoError(Object.assign(new Error("boom"), { code: "EACCES" }))).toEqual({
      code: "EACCES",
      message: "boom",
    });
    expect(errorToIoError(Object.assign(new Error("denied"), { name: "NotAllowedError" }))).toEqual({
      code: "NotAllowedError",
      message: "denied",
    });
    expect(errorToIoError({ message: "nested", cause: { code: "EPIPE" } })).toEqual({
      code: "EPIPE",
      message: "nested",
    });
    expect(errorToIoError("plain string")).toEqual({ code: "EIO", message: "plain string" });

    // normalizeDisplayConfig
    expect(normalizeDisplayConfig({ width: 320, height: 240 })).toEqual({
      kind: "ok",
      value: { title: "TriadScript", width: 320, height: 240, resizable: false },
    });
    expect(normalizeDisplayConfig({ title: "Pad", width: 1, height: 16384, resizable: true })).toEqual({
      kind: "ok",
      value: { title: "Pad", width: 1, height: 16384, resizable: true },
    });
    const badConfigs: DisplayConfig[] = [
      null as unknown as DisplayConfig,
      { title: 123 as unknown as string, width: 10, height: 10 },
      { width: 10, height: 10, resizable: "yes" as unknown as boolean },
      { width: 0, height: 10 },
      { width: 10, height: 0 },
      { width: -4, height: 10 },
      { width: 16385, height: 10 },
      { width: 10, height: 16385 },
      { width: 10.5, height: 10 },
      { width: Number.NaN, height: 10 },
      { width: 10, height: Number.POSITIVE_INFINITY },
    ];
    for (const cfg of badConfigs) {
      const res = normalizeDisplayConfig(cfg);
      expect(res.kind).toBe("err");
      if (res.kind === "err") expect(res.error.code).toBe("EINVAL");
    }

    // normalizeDisplayColor
    expect(normalizeDisplayColor({ r: -10, g: 127.6, b: 300, a: -0 })).toEqual({
      r: 0,
      g: 128,
      b: 255,
      a: 0,
    });
    expectTrapCode(() => normalizeDisplayColor(null as unknown as DisplayColor), "T003");
    expectTrapCode(() => normalizeDisplayColor({ r: Number.NaN, g: 0, b: 0, a: 255 }), "T003");
    expectTrapCode(
      () => normalizeDisplayColor({ r: 0, g: Number.POSITIVE_INFINITY, b: 0, a: 255 }),
      "T003",
    );

    // validateBlitRgba
    const px = new Uint8Array(16);
    expect(validateBlitRgba(px, 2, 2, 10, 10)).toBe(true);
    expect(validateBlitRgba(px, 2, 2, 0, 10)).toBe(false);
    expect(validateBlitRgba(px, 2, 2, 10, -1)).toBe(false);
    expect(validateBlitRgba(px, 2, 2, Number.NaN, 10)).toBe(false);
    expectTrapCode(() => validateBlitRgba(new Uint8ClampedArray(16) as unknown as Uint8Array, 2, 2, 2, 2), "T003");
    expectTrapCode(() => validateBlitRgba([0, 0, 0, 0] as unknown as Uint8Array, 1, 1, 1, 1), "T003");
    expectTrapCode(() => validateBlitRgba(px, 0, 2, 2, 2), "T002");
    expectTrapCode(() => validateBlitRgba(px, 2, 0, 2, 2), "T002");
    expectTrapCode(() => validateBlitRgba(px, -1, 2, 2, 2), "T002");
    expectTrapCode(() => validateBlitRgba(px, 16385, 1, 2, 2), "T002");
    expectTrapCode(() => validateBlitRgba(px, 1.5, 2, 2, 2), "T002");
    expectTrapCode(() => validateBlitRgba(px, Number.NaN, 2, 2, 2), "T002");
    expectTrapCode(() => validateBlitRgba(px.subarray(0, 12), 2, 2, 2, 2), "T002");
  });

  test("FakeDisplay records draw commands, preserves blitRgba copy safety, routes pushEvent/pollEvents, and disposes via await using", async () => {
    const fake = new FakeDisplay();
    const asCap: Capability = fake;
    const asDisp: Display = fake;
    expect(asCap.__triadCapability).toBe(true);
    expect(asDisp.__triadDisplay).toBe(true);
    expect(fake.surfaces).toEqual([]);
    expect(fake.presentCount).toBe(0);
    expect(fake.commands).toEqual([]);
    expect(fake.lastBlit).toBeUndefined();
    expect(fake.closed).toBe(false);

    // Pre-open pushEvent is buffered for the next opened surface
    const preEv: DisplayEvent = { kind: "keyDown", key: "Space", repeat: false, shift: true, ctrl: false, alt: false };
    fake.pushEvent(preEv);

    const badRes = await fake.open({ width: 0, height: 100 });
    expect(badRes.kind).toBe("err");
    if (badRes.kind === "err") expect(badRes.error.code).toBe("EINVAL");
    expect(fake.surfaces).toEqual([]);

    let escaped: FakeDisplaySurface | undefined;
    {
      const openRes = await fake.open({ width: 320, height: 240, resizable: true });
      expect(openRes.kind).toBe("ok");
      if (openRes.kind !== "ok") throw new Error(openRes.error.message);
      await using surface = openRes.value;
      escaped = surface;

      expect(surface.width).toBe(320);
      expect(surface.height).toBe(240);
      expect(surface.resizable).toBe(true);
      expect(surface.title).toBe("TriadScript");
      expect(fake.title).toBe("TriadScript");
      expect(surface.isOpen()).toBe(true);
      expect(surface.closed).toBe(false);
      expect(fake.surfaces).toEqual([surface]);

      // Clipboard round-trip and resize + textInput events
      expect(await surface.getClipboardText()).toEqual({ kind: "ok", value: "" });
      fake.setClipboardText("seeded");
      expect(await surface.getClipboardText()).toEqual({ kind: "ok", value: "seeded" });
      expect(await surface.setClipboardText("written")).toEqual({ kind: "ok", value: undefined });
      expect(fake.clipboardText).toBe("written");
      expectTrapCode(() => fake.setClipboardText(123 as unknown as string), "T003");
      await expect(surface.setClipboardText(123 as unknown as string)).rejects.toThrow(Trap);

      // Post-open pushEvent routes to open surface
      fake.pushEvent({ kind: "pointerDown", x: 10, y: 20, button: 0 });
      surface.pushEvent({ kind: "textInput", text: "Hello" });
      surface.pushEvent({ kind: "resize", width: 640, height: 360 });
      surface.pushEvent({ kind: "close" });
      expect(surface.pollEvents()).toEqual([
        preEv,
        { kind: "pointerDown", x: 10, y: 20, button: 0 },
        { kind: "textInput", text: "Hello" },
        { kind: "resize", width: 640, height: 360 },
        { kind: "close" },
      ]);
      expect(surface.width).toBe(640);
      expect(surface.height).toBe(360);
      expect(surface.pollEvents()).toEqual([]);

      surface.clear({ r: 10, g: 20, b: 30, a: 255 });
      surface.fillRect(1, 2, 10, 20, { r: 255, g: 0, b: 0, a: 200 });
      surface.fillRect(1, 2, 0, 20, { r: 255, g: 0, b: 0, a: 200 }); // empty rect skipped
      surface.strokeRect(3, 4, 12, 14, { r: 0, g: 255, b: 0, a: 255 });
      surface.drawLine(0, 0, 100, 50, { r: 0, g: 0, b: 255, a: 255 });
      surface.drawText(8, 12, "SynthPad", { r: 255, g: 255, b: 255, a: 255 });

      // blitRgba with byteOffset + copy safety (caller mutation must not affect lastBlit/commands)
      const backing = new Uint8Array(32);
      const view = backing.subarray(4, 20); // 2x2 RGBA = 16 bytes
      view.set([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]);
      surface.blitRgba(view, 2, 2, 16, 24, 32, 32);
      view.fill(0xff); // mutate original after blitRgba

      expect(surface.lastBlit).toEqual({
        pixels: new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]),
        srcWidth: 2,
        srcHeight: 2,
        dstX: 16,
        dstY: 24,
        dstW: 32,
        dstH: 32,
      });
      // Mutating returned lastBlit.pixels must not corrupt internal record
      surface.lastBlit!.pixels[0] = 99;
      expect(surface.lastBlit!.pixels[0]).toBe(1);

      expectTrapCode(() => surface.blitRgba(null as unknown as Uint8Array, 1, 1, 0, 0, 1, 1), "T003");
      expectTrapCode(() => surface.blitRgba(new Uint8Array(4), 2, 2, 0, 0, 2, 2), "T002");

      await surface.present();
      await surface.present();
      expect(surface.presentCount).toBe(2);
      expect(fake.presentCount).toBe(2);
      expect(surface.commands.map((c) => c.kind)).toEqual([
        "clear",
        "fillRect",
        "strokeRect",
        "drawLine",
        "drawText",
        "blitRgba",
      ]);

      await surface.close();
      await surface.close(); // idempotent
    }

    expect(escaped!.closed).toBe(true);
    expect(escaped!.isOpen()).toBe(false);
    expect(fake.closed).toBe(true);
    expect(escaped!.pollEvents()).toEqual([]);
    const closedGetClip = await escaped!.getClipboardText();
    expect(closedGetClip.kind).toBe("err");
    if (closedGetClip.kind === "err") expect(closedGetClip.error.code).toBe("EINVAL");
    const closedSetClip = await escaped!.setClipboardText("nope");
    expect(closedSetClip.kind).toBe("err");
    if (closedSetClip.kind === "err") expect(closedSetClip.error.code).toBe("EINVAL");
    await escaped!.present();
    expect(escaped!.presentCount).toBe(2);
    escaped!.clear({ r: 0, g: 0, b: 0, a: 255 });
    expect(escaped!.commands).toHaveLength(6);
  });

  test("FakeDisplay runs inside TriadScript test runner across C and Wasm", async () => {
    const dir = makeTempDir("triad-5b2-display-runner-");
    linkAllTriadPackages(dir);
    writeStrictConfig(dir);

    const entry = join(dir, "display_test.ts");
    writeFileSync(
      entry,
      `import { FakeDisplay, type DisplayColor } from "@kw4r3n/triad-display";
import { test, type Test } from "@kw4r3n/triad-core";

test("FakeDisplay works in TriadScript test runner", async (t: Test) => {
  const disp = new FakeDisplay();
  disp.pushEvent({ kind: "keyDown", key: "a", repeat: false, shift: false, ctrl: false, alt: false });
  const res = await disp.open({ title: "TestWin", width: 160, height: 120 });
  t.eq(res.kind, "ok");
  if (res.kind !== "ok") return;
  await using surface = res.value;
  const bg: DisplayColor = { r: 10, g: 20, b: 30, a: 255 };
  surface.clear(bg);
  surface.fillRect(10, 10, 20, 20, { r: 255, g: 0, b: 0, a: 255 });
  await surface.present();
  t.eq(surface.presentCount, 1);
  t.eq(surface.title, "TestWin");
  const evs = surface.pollEvents();
  t.eq(evs.length, 1);
  t.eq(evs[0]?.kind, "keyDown");
});
`,
      "utf8",
    );

    expect(checkFile(entry).diagnostics).toEqual([]);
    const runRes = await runTestFile(entry, {
      session: getSession(),
      backend: "both",
      nativeOptions: { cacheDir: join(dir, "c-cache") },
      wasmOptions: { cacheDir: join(dir, "w-cache") },
    });
    expect(runRes.diagnostics).toEqual([]);
    expect(runRes.results).toEqual([
      { name: "FakeDisplay works in TriadScript test runner", ok: true },
    ]);
  }, 45_000);
});

describe("Stage 5B2-3: @kw4r3n/triad-display/web createWebDisplay", () => {
  test("validates host.js (T003), handles missing document (ENOTSUP), invalid canvas/container (EINVAL), missing 2D context (EIO), and propagates Traps", async () => {
    expectTrapCode(
      () => createWebDisplay(null as unknown as { readonly js: ReturnType<typeof createHostJs> }),
      "T003",
    );
    expectTrapCode(
      () =>
        createWebDisplay({
          js: { __triadCapability: true, __triadJs: false } as unknown as ReturnType<
            typeof createHostJs
          >,
        }),
      "T003",
    );

    const js = createHostJs();
    const g = globalThis as Record<string, unknown>;
    const origDocDesc = Object.getOwnPropertyDescriptor(g, "document");
    delete g["document"];

    try {
      const noDocRes = await createWebDisplay({ js }).open({ width: 100, height: 100 });
      expect(noDocRes.kind).toBe("err");
      if (noDocRes.kind === "err") expect(noDocRes.error.code).toBe("ENOTSUP");

      const badCanvasRes = await createWebDisplay({ js }, { canvas: null }).open({ width: 100, height: 100 });
      expect(badCanvasRes.kind).toBe("err");
      if (badCanvasRes.kind === "err") expect(badCanvasRes.error.code).toBe("EINVAL");

      const nullCtxMock = createMockCanvasAndCtx({ returnNullCtx: true });
      const nullCtxRes = await createWebDisplay({ js }, { canvas: nullCtxMock.canvas }).open({
        width: 100,
        height: 100,
      });
      expect(nullCtxRes.kind).toBe("err");
      if (nullCtxRes.kind === "err") expect(nullCtxRes.error.code).toBe("EIO");
      expect(nullCtxMock.getRemoved()).toBe(false);

      const errCtxMock = createMockCanvasAndCtx({
        throwOnGetContext: Object.assign(new Error("2D blocked"), { name: "NotSupportedError" }),
      });
      const errCtxRes = await createWebDisplay({ js }, { canvas: errCtxMock.canvas }).open({
        width: 100,
        height: 100,
      });
      expect(errCtxRes.kind).toBe("err");
      if (errCtxRes.kind === "err") {
        expect(errCtxRes.error).toEqual({ code: "NotSupportedError", message: "2D blocked" });
      }

      const trapCtxMock = createMockCanvasAndCtx({
        throwOnGetContext: (() => {
          try {
            trap("T006", "trap in getContext");
          } catch (e) {
            return e;
          }
          return undefined;
        })(),
      });
      await expect(
        createWebDisplay({ js }, { canvas: trapCtxMock.canvas }).open({ width: 100, height: 100 }),
      ).rejects.toThrow(Trap);

      // Missing container in document -> EIO; bad explicit container -> EINVAL; Trap in createElement -> Trap
      g["document"] = {
        getElementById: () => null,
        body: null,
        createElement: () => createMockCanvasAndCtx().canvas,
      };
      const noContainerRes = await createWebDisplay({ js }).open({ width: 80, height: 60 });
      expect(noContainerRes.kind).toBe("err");
      if (noContainerRes.kind === "err") expect(noContainerRes.error.code).toBe("EIO");

      const badContainerRes = await createWebDisplay({ js }, { container: null }).open({ width: 80, height: 60 });
      expect(badContainerRes.kind).toBe("err");
      if (badContainerRes.kind === "err") expect(badContainerRes.error.code).toBe("EINVAL");

      const createdOwned = createMockCanvasAndCtx({
        throwOnGetContext: (() => {
          try {
            trap("T008", "trap after create");
          } catch (e) {
            return e;
          }
          return undefined;
        })(),
      });
      g["document"] = {
        body: { appendChild() {} },
        createElement: () => createdOwned.canvas,
      };
      await expect(createWebDisplay({ js }).open({ width: 80, height: 60 })).rejects.toThrow(Trap);
      expect(createdOwned.getRemoved()).toBe(true);

      // createElement throws Error -> EIO; throws Trap -> propagates Trap
      g["document"] = {
        body: { appendChild() {} },
        createElement() {
          throw Object.assign(new Error("dom blocked"), { name: "SecurityError" });
        },
      };
      const domErrRes = await createWebDisplay({ js }).open({ width: 80, height: 60 });
      expect(domErrRes.kind).toBe("err");
      if (domErrRes.kind === "err") {
        expect(domErrRes.error).toEqual({ code: "SecurityError", message: "dom blocked" });
      }

      g["document"] = {
        body: { appendChild() {} },
        createElement() {
          trap("T006", "createElement trap");
        },
      };
      await expect(createWebDisplay({ js }).open({ width: 80, height: 60 })).rejects.toThrow(Trap);

      // Explicit opts.container and document.body fallback when #app is absent
      const explicitContainerNodes: unknown[] = [];
      const explicitCanvas = createMockCanvasAndCtx();
      g["document"] = {
        body: { appendChild() {} },
        getElementById: () => null,
        createElement: () => explicitCanvas.canvas,
      };
      const containerRes = await createWebDisplay(
        { js },
        { container: { appendChild: (n: unknown) => explicitContainerNodes.push(n) } },
      ).open({ width: 40, height: 30 });
      expect(containerRes.kind).toBe("ok");
      if (containerRes.kind !== "ok") throw new Error(containerRes.error.message);
      expect(explicitContainerNodes).toEqual([explicitCanvas.canvas]);
      await containerRes.value.close();
      expect(explicitCanvas.getRemoved()).toBe(true);

      const bodyNodes: unknown[] = [];
      const bodyCanvas = createMockCanvasAndCtx();
      g["document"] = {
        body: { appendChild: (n: unknown) => bodyNodes.push(n) },
        getElementById: () => null,
        createElement: () => bodyCanvas.canvas,
      };
      const bodyRes = await createWebDisplay({ js }).open({ width: 40, height: 30 });
      expect(bodyRes.kind).toBe("ok");
      if (bodyRes.kind !== "ok") throw new Error(bodyRes.error.message);
      expect(bodyNodes).toEqual([bodyCanvas.canvas]);
      await bodyRes.value.close();
      expect(bodyCanvas.getRemoved()).toBe(true);
    } finally {
      if (origDocDesc) Object.defineProperty(g, "document", origDocDesc);
      else delete g["document"];
    }
  });

  test("executes Canvas2D draw ops, reuses scratch canvas + ImageData, mounts/cleans owned canvas in #app, and normalizes/cleans DOM events", async () => {
    const js = createHostJs();
    const g = globalThis as Record<string, unknown>;
    const origDocDesc = Object.getOwnPropertyDescriptor(g, "document");
    const origWinDesc = Object.getOwnPropertyDescriptor(g, "window");
    const origRafDesc = Object.getOwnPropertyDescriptor(g, "requestAnimationFrame");
    const origImgDesc = Object.getOwnPropertyDescriptor(g, "ImageData");

    const scratchMocks: Array<ReturnType<typeof createMockCanvasAndCtx>> = [];
    const mainCanvasMock = createMockCanvasAndCtx({
      rect: { left: 100, top: 50, width: 320, height: 240 },
    });
    const appChildren: unknown[] = [];
    const appContainer = {
      appendChild(node: unknown) {
        appChildren.push(node);
      },
    };
    const mockDoc = {
      title: "Initial",
      body: { appendChild() {} },
      getElementById(id: string) {
        return id === "app" ? appContainer : null;
      },
      createElement(tag: string) {
        if (tag !== "canvas") return null;
        if (appChildren.length === 0) return mainCanvasMock.canvas;
        const scratch = createMockCanvasAndCtx();
        scratchMocks.push(scratch);
        return scratch.canvas;
      },
    };
    const mockWin = createMockEventTarget();
    let rafCalls = 0;

    g["document"] = mockDoc;
    g["window"] = mockWin;
    g["requestAnimationFrame"] = (cb: (t: number) => void) => {
      rafCalls += 1;
      queueMicrotask(() => cb(16));
      return 1;
    };

    try {
      const display = createWebDisplay({ js });
      let closedSurface: DisplaySurface | undefined;
      {
        const openRes = await display.open({ title: "Web Pad", width: 640, height: 480 });
        expect(openRes.kind).toBe("ok");
        if (openRes.kind !== "ok") throw new Error(openRes.error.message);
        await using surface = openRes.value;
        closedSurface = surface;

        expect(appChildren).toEqual([mainCanvasMock.canvas]);
        expect(mockDoc.title).toBe("Web Pad");
        expect(mainCanvasMock.canvas.width).toBe(640);
        expect(mainCanvasMock.canvas.height).toBe(480);
        expect(mainCanvasMock.canvas.id).toBe("triad-canvas");
        expect(mainCanvasMock.canvas.tabIndex).toBe(0);

        // Draw ops
        surface.clear({ r: 10, g: 20, b: 30, a: 255 });
        surface.clear({ r: 10, g: 20, b: 30, a: 0 });
        surface.fillRect(4, 8, 20, 12, { r: 255, g: 0, b: 0, a: 255 });
        surface.strokeRect(10, 20, 30, 40, { r: 0, g: 255, b: 0, a: 255 });
        surface.drawLine(1, 2, 11, 22, { r: 0, g: 0, b: 255, a: 255 });
        surface.drawText(5, 6, "Hello", { r: 255, g: 255, b: 255, a: 255 });

        expect(mainCanvasMock.ops).toEqual([
          { op: "clearRect", args: [0, 0, 640, 480] },
          { op: "fillRect", args: [0, 0, 640, 480, "rgba(10,20,30,1)"] },
          { op: "clearRect", args: [0, 0, 640, 480] },
          { op: "fillRect", args: [4, 8, 20, 12, "rgba(255,0,0,1)"] },
          { op: "strokeRect", args: [10.5, 20.5, 29, 39, "rgba(0,255,0,1)", 1] },
          { op: "beginPath", args: [] },
          { op: "moveTo", args: [1.5, 2.5] },
          { op: "lineTo", args: [11.5, 22.5] },
          { op: "stroke", args: ["rgba(0,0,255,1)", 1] },
          {
            op: "fillText",
            args: [
              "Hello",
              5,
              6,
              "rgba(255,255,255,1)",
              "12px ui-monospace, SFMono-Regular, Menlo, monospace",
              "top",
              "left",
            ],
          },
        ]);

        // blitRgba creates and reuses scratch canvas + ImageData with imageSmoothingEnabled = false
        const px = new Uint8Array([1, 2, 3, 255, 4, 5, 6, 255]);
        const px2 = px.subarray(0, 4); // 1x1
        surface.blitRgba(px2, 1, 1, 10, 12, 8, 8);
        surface.blitRgba(new Uint8Array([9, 8, 7, 255]), 1, 1, 20, 22, 8, 8);
        expect(scratchMocks).toHaveLength(1);
        const scratch = scratchMocks[0]!;
        expect(scratch.ops.filter((o) => o.op === "createImageData")).toHaveLength(1);
        expect(scratch.ops.filter((o) => o.op === "putImageData")).toHaveLength(2);
        const drawImgs = mainCanvasMock.ops.filter((o) => o.op === "drawImage");
        expect(drawImgs).toHaveLength(2);
        expect(drawImgs[0]!.args.slice(1)).toEqual([10, 12, 8, 8, false]);
        expect(mainCanvasMock.ctx.imageSmoothingEnabled).toBe(true); // restored after blitRgba

        // present() via rAF
        await surface.present();
        expect(rafCalls).toBe(1);

        // DOM event listener registration & normalization
        expect(mainCanvasMock.target.listeners.get("wheel")?.[0]?.options).toEqual({ passive: false });
        mainCanvasMock.target.dispatch("pointerdown", {
          clientX: 260,
          clientY: 170,
          button: 0,
          buttons: 1,
          pointerId: 7,
        });
        expect(mainCanvasMock.getFocusCalls()).toBe(1);
        expect(mainCanvasMock.getCapturedPointerId()).toBe(7);

        mainCanvasMock.target.dispatch("pointermove", {
          clientX: 180,
          clientY: 110,
          button: 0,
          buttons: 3,
        });
        mockWin.dispatch("pointerup", {
          clientX: 420,
          clientY: 290,
          button: 2,
          buttons: 0,
        });
        // Stray pointerup outside canvas after release is ignored
        mockWin.dispatch("pointerup", {
          clientX: 10,
          clientY: 10,
          button: 0,
          buttons: 0,
          target: { tagName: "BUTTON" },
        });

        let wheelPrevented = false;
        mainCanvasMock.target.dispatch("wheel", {
          clientX: 100,
          clientY: 50,
          deltaX: 12,
          deltaY: -24,
          preventDefault() {
            wheelPrevented = true;
          },
        });
        expect(wheelPrevented).toBe(true);

        // Form inputs skipped, Space -> "Space", uppercase 'Z' -> 'z', ArrowUp prevented
        mockWin.dispatch("keydown", { key: "a", target: { tagName: "INPUT" } });
        mockWin.dispatch("keyup", { key: "a", target: { tagName: "TEXTAREA" } });
        mockWin.dispatch("keydown", { key: "b", target: { tagName: "SELECT" } });

        let spacePrevented = false;
        let arrowPrevented = false;
        mockWin.dispatch("keydown", {
          key: " ",
          repeat: true,
          shiftKey: true,
          ctrlKey: false,
          altKey: true,
          preventDefault() {
            spacePrevented = true;
          },
        });
        mockWin.dispatch("keydown", {
          key: "ArrowUp",
          repeat: false,
          shiftKey: false,
          ctrlKey: true,
          altKey: false,
          preventDefault() {
            arrowPrevented = true;
          },
        });
        mockWin.dispatch("keyup", {
          key: "Z",
          shiftKey: true,
          ctrlKey: false,
          altKey: false,
        });
        expect(spacePrevented).toBe(true);
        expect(arrowPrevented).toBe(true);

        expect(surface.pollEvents()).toEqual([
          { kind: "pointerDown", x: 320, y: 240, button: 0 },
          { kind: "pointerMove", x: 160, y: 120, buttons: 3 },
          { kind: "pointerUp", x: 640, y: 480, button: 2 },
          { kind: "wheel", x: 0, y: 0, dx: 12, dy: -24 },
          { kind: "keyDown", key: "Space", repeat: true, shift: true, ctrl: false, alt: true },
          { kind: "keyDown", key: "ArrowUp", repeat: false, shift: false, ctrl: true, alt: false },
          { kind: "keyUp", key: "z", shift: true, ctrl: false, alt: false },
        ]);
      }

      // Close / await using removes owned canvas and detaches all listeners
      expect(closedSurface!.isOpen()).toBe(false);
      expect(mainCanvasMock.getRemoved()).toBe(true);
      expect(mainCanvasMock.target.listenerCount()).toBe(0);
      expect(mockWin.listenerCount()).toBe(0);
      await closedSurface!.close(); // idempotent

      // Caller-provided canvas + fallback global ImageData + queueMicrotask + rAF timeout safety
      delete g["requestAnimationFrame"];
      class MockImageData {
        readonly width: number;
        readonly height: number;
        readonly data: Uint8ClampedArray;
        constructor(w: number, h: number) {
          this.width = w;
          this.height = h;
          this.data = new Uint8ClampedArray(w * h * 4);
        }
      }
      g["ImageData"] = MockImageData;

      const callerScratch = createMockCanvasAndCtx({ omitCreateImageData: true });
      const callerDoc = {
        createElement: () => callerScratch.canvas,
      };
      const callerCanvas = createMockCanvasAndCtx({ ownerDocument: callerDoc });
      const callerDisplay = createWebDisplay({ js }, { canvas: callerCanvas.canvas });
      const res2 = await callerDisplay.open({ width: 64, height: 64 });
      expect(res2.kind).toBe("ok");
      if (res2.kind !== "ok") throw new Error(res2.error.message);
      await using s2 = res2.value;
      s2.blitRgba(new Uint8Array([10, 20, 30, 40]), 1, 1, 0, 0, 2, 2);
      expect(callerScratch.ops.some((o) => o.op === "putImageData")).toBe(true);
      await s2.present(); // queueMicrotask branch

      // Stalled requestAnimationFrame falls back to 50ms timeout
      g["requestAnimationFrame"] = () => 1;
      await s2.present();

      await s2.close();
      expect(callerCanvas.getRemoved()).toBe(false);
    } finally {
      if (origDocDesc) Object.defineProperty(g, "document", origDocDesc);
      else delete g["document"];
      if (origWinDesc) Object.defineProperty(g, "window", origWinDesc);
      else delete g["window"];
      if (origRafDesc) Object.defineProperty(g, "requestAnimationFrame", origRafDesc);
      else delete g["requestAnimationFrame"];
      if (origImgDesc) Object.defineProperty(g, "ImageData", origImgDesc);
      else delete g["ImageData"];
    }
  });

  test("handles resizable ResizeObserver/window resize, textInput (keydown + IME compositionend), and navigator.clipboard in WebDisplay", async () => {
    const js = createHostJs();
    const g = globalThis as Record<string, unknown>;
    const origWinDesc = Object.getOwnPropertyDescriptor(g, "window");
    const origNavDesc = Object.getOwnPropertyDescriptor(g, "navigator");
    const origRoDesc = Object.getOwnPropertyDescriptor(g, "ResizeObserver");

    const canvasMock = createMockCanvasAndCtx();
    const mockWin = Object.assign(createMockEventTarget(), {
      innerWidth: 400,
      innerHeight: 300,
    });
    let observedTarget: unknown;
    let observerDisconnected = false;
    let observerCb: ((entries: readonly { readonly contentRect?: { readonly width: number; readonly height: number } }[]) => void) | undefined;
    class MockResizeObserver {
      constructor(
        cb: (entries: readonly { readonly contentRect?: { readonly width: number; readonly height: number } }[]) => void,
      ) {
        observerCb = cb;
      }
      observe(target: unknown): void {
        observedTarget = target;
      }
      disconnect(): void {
        observerDisconnected = true;
      }
    }

    let clipboardValue = "initial";
    let failWrite = false;
    const mockNavigator = {
      clipboard: {
        async readText(): Promise<string> {
          return clipboardValue;
        },
        async writeText(text: string): Promise<void> {
          if (failWrite) throw Object.assign(new Error("denied"), { name: "NotAllowedError" });
          clipboardValue = text;
        },
      },
    };

    g["window"] = mockWin;
    g["ResizeObserver"] = MockResizeObserver;
    delete g["navigator"];

    try {
      const display = createWebDisplay({ js }, { canvas: canvasMock.canvas });
      const openRes = await display.open({ width: 200, height: 100, resizable: true });
      expect(openRes.kind).toBe("ok");
      if (openRes.kind !== "ok") throw new Error(openRes.error.message);
      const surface = openRes.value;

      expect(observedTarget).toBe(canvasMock.canvas);

      // Missing navigator.clipboard -> ENOTSUP
      const noClipGet = await surface.getClipboardText();
      expect(noClipGet.kind).toBe("err");
      if (noClipGet.kind === "err") expect(noClipGet.error.code).toBe("ENOTSUP");
      const noClipSet = await surface.setClipboardText("abc");
      expect(noClipSet.kind).toBe("err");
      if (noClipSet.kind === "err") expect(noClipSet.error.code).toBe("ENOTSUP");

      // Available navigator.clipboard -> round-trip & error propagation
      Object.defineProperty(g, "navigator", { value: mockNavigator, configurable: true });
      expect(await surface.getClipboardText()).toEqual({ kind: "ok", value: "initial" });
      expect(await surface.setClipboardText("copied")).toEqual({ kind: "ok", value: undefined });
      expect(clipboardValue).toBe("copied");
      failWrite = true;
      expect(await surface.setClipboardText("blocked")).toEqual({
        kind: "err",
        error: { code: "NotAllowedError", message: "denied" },
      });

      // textInput via printable keydown + compositionend; non-printable / ctrl / composing / form ignored
      mockWin.dispatch("keydown", { key: "A" });
      mockWin.dispatch("keydown", { key: " " });
      mockWin.dispatch("keydown", { key: "Enter" });
      mockWin.dispatch("keydown", { key: "c", ctrlKey: true });
      mockWin.dispatch("keydown", { key: "k", isComposing: true });
      mockWin.dispatch("keydown", { key: "x", target: { tagName: "INPUT" } });
      mockWin.dispatch("compositionend", { data: "日本語" });
      mockWin.dispatch("compositionend", { data: "skip", target: { tagName: "TEXTAREA" } });

      // ResizeObserver + window resize update surface width/height and canvas dimensions
      observerCb?.([{ contentRect: { width: 500, height: 250 } }]);
      expect(surface.width).toBe(500);
      expect(surface.height).toBe(250);
      expect(canvasMock.canvas.width).toBe(500);
      expect(canvasMock.canvas.height).toBe(250);

      // window resize (when getBoundingClientRect returns zero, falls back to window.innerWidth/innerHeight)
      canvasMock.canvas.width = 0;
      canvasMock.canvas.height = 0;
      mockWin.dispatch("resize", {});
      expect(surface.width).toBe(400);
      expect(surface.height).toBe(300);

      expect(surface.pollEvents()).toEqual([
        { kind: "keyDown", key: "a", repeat: false, shift: false, ctrl: false, alt: false },
        { kind: "textInput", text: "A" },
        { kind: "keyDown", key: "Space", repeat: false, shift: false, ctrl: false, alt: false },
        { kind: "textInput", text: " " },
        { kind: "keyDown", key: "Enter", repeat: false, shift: false, ctrl: false, alt: false },
        { kind: "keyDown", key: "c", repeat: false, shift: false, ctrl: true, alt: false },
        { kind: "keyDown", key: "k", repeat: false, shift: false, ctrl: false, alt: false },
        { kind: "textInput", text: "日本語" },
        { kind: "resize", width: 500, height: 250 },
        { kind: "resize", width: 400, height: 300 },
      ]);

      await surface.close();
      expect(observerDisconnected).toBe(true);
      expect(mockWin.listenerCount()).toBe(0);
    } finally {
      if (origWinDesc) Object.defineProperty(g, "window", origWinDesc);
      else delete g["window"];
      if (origNavDesc) Object.defineProperty(g, "navigator", origNavDesc);
      else delete g["navigator"];
      if (origRoDesc) Object.defineProperty(g, "ResizeObserver", origRoDesc);
      else delete g["ResizeObserver"];
    }
  });

  test("ignores keydown, keyup, and compositionend from buttons, summary, links, and contentEditable targets without calling preventDefault", async () => {
    const js = createHostJs();
    const g = globalThis as Record<string, unknown>;
    const origWinDesc = Object.getOwnPropertyDescriptor(g, "window");

    const canvasMock = createMockCanvasAndCtx();
    const mockWin = createMockEventTarget();
    g["window"] = mockWin;

    try {
      const display = createWebDisplay({ js }, { canvas: canvasMock.canvas });
      const openRes = await display.open({ width: 200, height: 100 });
      expect(openRes.kind).toBe("ok");
      if (openRes.kind !== "ok") throw new Error(openRes.error.message);
      const surface = openRes.value;

      const ignoredTargets = [
        { tagName: "BUTTON" },
        { tagName: "button" },
        { tagName: "SUMMARY" },
        { tagName: "A" },
        { tagName: "DIV", isContentEditable: true },
      ];

      let ignoredPreventCount = 0;
      const ignoredPreventDefault = () => {
        ignoredPreventCount += 1;
      };

      for (const target of ignoredTargets) {
        mockWin.dispatch("keydown", { key: " ", target, preventDefault: ignoredPreventDefault });
        mockWin.dispatch("keydown", { key: "ArrowUp", target, preventDefault: ignoredPreventDefault });
        mockWin.dispatch("keyup", { key: " ", target, preventDefault: ignoredPreventDefault });
        mockWin.dispatch("keyup", { key: "ArrowUp", target, preventDefault: ignoredPreventDefault });
        mockWin.dispatch("compositionend", { data: "日本語", target });
      }

      expect(ignoredPreventCount).toBe(0);
      expect(surface.pollEvents()).toEqual([]);

      let canvasSpacePrevented = false;
      let divArrowPrevented = false;
      mockWin.dispatch("keydown", {
        key: " ",
        target: { tagName: "CANVAS" },
        preventDefault() {
          canvasSpacePrevented = true;
        },
      });
      mockWin.dispatch("keydown", {
        key: "ArrowUp",
        target: { tagName: "DIV" },
        preventDefault() {
          divArrowPrevented = true;
        },
      });
      mockWin.dispatch("keyup", { key: " ", target: { tagName: "CANVAS" } });
      mockWin.dispatch("keyup", { key: "ArrowUp", target: { tagName: "DIV" } });
      mockWin.dispatch("compositionend", { data: "かな", target: { tagName: "DIV" } });

      expect(canvasSpacePrevented).toBe(true);
      expect(divArrowPrevented).toBe(true);
      expect(surface.pollEvents()).toEqual([
        { kind: "keyDown", key: "Space", repeat: false, shift: false, ctrl: false, alt: false },
        { kind: "textInput", text: " " },
        { kind: "keyDown", key: "ArrowUp", repeat: false, shift: false, ctrl: false, alt: false },
        { kind: "keyUp", key: "Space", shift: false, ctrl: false, alt: false },
        { kind: "keyUp", key: "ArrowUp", shift: false, ctrl: false, alt: false },
        { kind: "textInput", text: "かな" },
      ]);

      await surface.close();
    } finally {
      if (origWinDesc) Object.defineProperty(g, "window", origWinDesc);
      else delete g["window"];
    }
  });
});

describe("Stage 5B2-3: @kw4r3n/triad-display/sdl createSdlDisplay", () => {
  test("validates host.js (T003), invalid config (EINVAL), missing SDL3 (ENOENT), and non-linux (ENOTSUP)", async () => {
    expectTrapCode(
      () => createSdlDisplay(null as unknown as { readonly js: ReturnType<typeof createHostJs> }),
      "T003",
    );
    expectTrapCode(
      () =>
        createSdlDisplay({
          js: { __triadCapability: true, __triadJs: false } as unknown as ReturnType<
            typeof createHostJs
          >,
        }),
      "T003",
    );

    const js = createHostJs();
    const dir = makeTempDir("triad-5b2-disp-sdl-err-");
    const sdlDisp = createSdlDisplay(
      { js },
      { pkgConfig: join(dir, "missing-pkg-config"), cacheDir: makePrivateCache(dir) },
    );
    expect(sdlDisp.__triadCapability).toBe(true);
    expect(sdlDisp.__triadDisplay).toBe(true);

    const badCfg = await sdlDisp.open({ width: 0, height: 100 });
    expect(badCfg.kind).toBe("err");
    if (badCfg.kind === "err") expect(badCfg.error.code).toBe("EINVAL");

    const missingSdl = await sdlDisp.open({ width: 100, height: 100 });
    expect(missingSdl.kind).toBe("err");
    if (missingSdl.kind === "err") expect(missingSdl.error.code).toBe("ENOENT");

    const origPlat = Object.getOwnPropertyDescriptor(process, "platform");
    Object.defineProperty(process, "platform", { value: "freebsd", configurable: true });
    try {
      const unsupported = await createSdlDisplay({ js }).open({ width: 100, height: 100 });
      expect(unsupported.kind).toBe("err");
      if (unsupported.kind === "err") expect(unsupported.error.code).toBe("ENOTSUP");
    } finally {
      if (origPlat) Object.defineProperty(process, "platform", origPlat);
    }
  });

  test.skipIf(!hasSdl3())(
    "opens SDL3 window under SDL_VIDEO_DRIVER=dummy, executes 2D ops + blitRgba, yields tick on present(), polls events, and disposes via await using",
    async () => {
      const js = createHostJs();
      const dir = makeTempDir("triad-5b2-disp-sdl-run-");
      const prevVideoDriver = process.env.SDL_VIDEO_DRIVER;
      const prevLegacyVideoDriver = process.env.SDL_VIDEODRIVER;
      process.env.SDL_VIDEO_DRIVER = "dummy";
      process.env.SDL_VIDEODRIVER = "dummy";

      try {
        const opts: SdlDisplayOptions = {
          cacheDir: makePrivateCache(dir),
          nodeIncludeDir: getNodeIncludeDir(),
        };
        const display = createSdlDisplay({ js }, opts);
        let closedSurface: DisplaySurface | undefined;
        {
          const openRes = await display.open({ title: "SDL Display", width: 120, height: 90, resizable: true });
          expect(openRes.kind).toBe("ok");
          if (openRes.kind !== "ok") throw new Error(openRes.error.message);
          await using surface = openRes.value;
          closedSurface = surface;

          expect(surface.width).toBe(120);
          expect(surface.height).toBe(90);
          expect(surface.isOpen()).toBe(true);

          expect(await surface.setClipboardText("SDL Clip 日本語")).toEqual({ kind: "ok", value: undefined });
          expect(await surface.getClipboardText()).toEqual({ kind: "ok", value: "SDL Clip 日本語" });
          await expect(surface.setClipboardText(42 as unknown as string)).rejects.toThrow(Trap);

          surface.clear({ r: 10, g: 20, b: 30, a: 255 });
          surface.fillRect(4, 5, 20, 15, { r: 255, g: 0, b: 0, a: 255 });
          surface.strokeRect(8, 9, 30, 20, { r: 0, g: 255, b: 0, a: 255 });
          surface.drawLine(0, 0, 119, 89, { r: 0, g: 0, b: 255, a: 255 });
          surface.drawText(6, 6, "SDL3 OK", { r: 255, g: 255, b: 255, a: 255 });

          const backing = new Uint8Array(32);
          backing.fill(0x80);
          const pixels = backing.subarray(8, 24);
          surface.blitRgba(pixels, 2, 2, 10, 10, 16, 16);
          expectTrapCode(
            () => surface.blitRgba("bad" as unknown as Uint8Array, 1, 1, 0, 0, 1, 1),
            "T003",
          );
          expectTrapCode(() => surface.blitRgba(pixels.subarray(0, 8), 2, 2, 0, 0, 1, 1), "T002");

          // present() yields via setImmediate tick
          let immediateRan = false;
          setImmediate(() => {
            immediateRan = true;
          });
          await surface.present();
          expect(immediateRan).toBe(true);

          const events = surface.pollEvents();
          expect(Array.isArray(events)).toBe(true);

          await surface.close();
          await surface.close(); // idempotent
        }

        expect(closedSurface!.isOpen()).toBe(false);
        expect(closedSurface!.pollEvents()).toEqual([]);
        const closedGetClip = await closedSurface!.getClipboardText();
        expect(closedGetClip.kind).toBe("err");
        if (closedGetClip.kind === "err") expect(closedGetClip.error.code).toBe("EINVAL");
        const closedSetClip = await closedSurface!.setClipboardText("after close");
        expect(closedSetClip.kind).toBe("err");
        if (closedSetClip.kind === "err") expect(closedSetClip.error.code).toBe("EINVAL");
        await closedSurface!.present();
        closedSurface!.clear({ r: 0, g: 0, b: 0, a: 255 });
      } finally {
        if (prevVideoDriver === undefined) delete process.env.SDL_VIDEO_DRIVER;
        else process.env.SDL_VIDEO_DRIVER = prevVideoDriver;
        if (prevLegacyVideoDriver === undefined) delete process.env.SDL_VIDEODRIVER;
        else process.env.SDL_VIDEODRIVER = prevLegacyVideoDriver;
      }
    },
    30_000,
  );
});

describe("Stage 5B2-3: @kw4r3n/triad-display types:[], Node 24 type-stripping, Browser E4009/bundle, and Capability invariants", () => {
  test("packages/display/tsconfig.json passes tsc, .d.ts files are pure, and Node 24 native type-stripping loads all entrypoints", () => {
    const pkgJson = JSON.parse(readFileSync(join(DISPLAY_PKG_DIR, "package.json"), "utf8")) as {
      readonly name: string;
      readonly exports: Record<string, unknown>;
    };
    expect(pkgJson.name).toBe("@kw4r3n/triad-display");
    expect(pkgJson.exports).toEqual({
      ".": "./src/index.ts",
      "./web": {
        types: "./src/web.d.ts",
        import: "./src/web.ts",
        default: "./src/web.ts",
      },
      "./sdl": {
        types: "./src/sdl.d.ts",
        import: "./src/sdl.ts",
        default: "./src/sdl.ts",
      },
    });

    const webDts = readFileSync(join(DISPLAY_PKG_DIR, "src", "web.d.ts"), "utf8");
    const sdlDts = readFileSync(join(DISPLAY_PKG_DIR, "src", "sdl.d.ts"), "utf8");
    const forbiddenDom =
      /\b(HTMLCanvasElement|CanvasRenderingContext2D|Document|Window|HTMLElement|PointerEvent|KeyboardEvent|WheelEvent|ImageData|AudioContext|NodeJS|Buffer)\b/;
    expect(webDts).not.toMatch(/node:/);
    expect(webDts).not.toMatch(forbiddenDom);
    expect(sdlDts).not.toMatch(/node:/);
    expect(sdlDts).not.toMatch(forbiddenDom);

    for (const rel of ["index.ts", "web.ts", "sdl.ts"]) {
      const src = readFileSync(join(DISPLAY_PKG_DIR, "src", rel), "utf8");
      expect(src).not.toMatch(/^\s*(?:export\s+)?enum\s+/m);
      expect(src).not.toMatch(/^\s*(?:export\s+)?namespace\s+/m);
      expect(src).not.toMatch(
        /\bconstructor\s*\([^)]*(?:^|[,(]\s*)(?:public|private|protected|readonly)\s+[A-Za-z_$][\w$]*\s*(?:[?:,=)]|$)/,
      );
    }

    const tscRes = spawnSync(
      process.execPath,
      [TSC_BIN, "-p", join(DISPLAY_PKG_DIR, "tsconfig.json"), "--noEmit"],
      { encoding: "utf8" },
    );
    if (tscRes.status !== 0) {
      throw new Error(`packages/display tsc failed:\n${tscRes.stdout}\n${tscRes.stderr}`);
    }
    expect(tscRes.status).toBe(0);

    const nodeRes = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import * as d from ${JSON.stringify(pathToFileURL(join(DISPLAY_PKG_DIR, "src", "index.ts")).href)};
import * as w from ${JSON.stringify(pathToFileURL(join(DISPLAY_PKG_DIR, "src", "web.ts")).href)};
import * as s from ${JSON.stringify(pathToFileURL(join(DISPLAY_PKG_DIR, "src", "sdl.ts")).href)};
console.log(typeof d.FakeDisplay, typeof d.normalizeDisplayColor, typeof w.createWebDisplay, typeof s.createSdlDisplay);`,
      ],
      { encoding: "utf8" },
    );
    expect(nodeRes.status, nodeRes.stderr).toBe(0);
    expect(nodeRes.stdout.trim()).toBe("function function function function");
  });

  test("consumer projects with types:[] and exactOptionalPropertyTypes:true typecheck @kw4r3n/triad-display, @kw4r3n/triad-display/web, and @kw4r3n/triad-display/sdl under NodeNext and Bundler", () => {
    const dir = makeTempDir("triad-5b2-display-tsc-");
    linkAllTriadPackages(dir);

    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({ name: "triad-5b2-display-consumer", private: true, type: "module" }, null, 2),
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
              "@kw4r3n/triad-core": [BUNDLED_CORE_ENTRY],
              "@kw4r3n/triad-std": [join(REPO_ROOT, "packages", "std", "src", "index.ts")],
              "@kw4r3n/triad-sdl": [join(SDL_PKG_DIR, "src", "index.d.ts")],
              "@kw4r3n/triad-display": [join(DISPLAY_PKG_DIR, "src", "index.ts")],
              "@kw4r3n/triad-display/web": [join(DISPLAY_PKG_DIR, "src", "web.d.ts")],
              "@kw4r3n/triad-display/sdl": [join(DISPLAY_PKG_DIR, "src", "sdl.d.ts")],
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
      `import {
  FakeDisplay,
  type Display,
  type DisplayColor,
  type DisplayConfig,
  type DisplayEvent,
  type DisplaySurface,
  type FakeDisplaySurface,
} from "@kw4r3n/triad-display";
import { createSdlDisplay, type SdlDisplayOptions } from "@kw4r3n/triad-display/sdl";
import { createWebDisplay, type WebDisplayOptions } from "@kw4r3n/triad-display/web";
import type { Capability, HostCaps, Result } from "@kw4r3n/triad-core";
import type { IoError } from "@kw4r3n/triad-std";

export async function runDisplay(
  host: HostCaps,
  useSdl: boolean,
  canvas?: unknown,
): Promise<Result<void, IoError>> {
  const webOpts: WebDisplayOptions = canvas !== undefined ? { canvas } : {};
  const sdlOpts: SdlDisplayOptions = { cacheDir: "/tmp/sdl" };
  const disp: Display = useSdl ? createSdlDisplay(host, sdlOpts) : createWebDisplay(host, webOpts);
  const cap: Capability = disp;
  void cap;
  const cfg: DisplayConfig = { title: "Demo", width: 320, height: 240, resizable: true };
  const openRes: Result<DisplaySurface, IoError> = await disp.open(cfg);
  if (openRes.kind === "err") return openRes;
  await using surface = openRes.value;
  const white: DisplayColor = { r: 255, g: 255, b: 255, a: 255 };
  surface.clear(white);
  surface.fillRect(0, 0, 10, 10, white);
  surface.strokeRect(2, 2, 6, 6, white);
  surface.drawLine(0, 0, 10, 10, white);
  surface.drawText(4, 4, "hi", white);
  surface.blitRgba(new Uint8Array(4), 1, 1, 0, 0, 4, 4);
  const clipSet: Result<void, IoError> = await surface.setClipboardText("hi");
  if (clipSet.kind === "err") return clipSet;
  const clipGet: Result<string, IoError> = await surface.getClipboardText();
  if (clipGet.kind === "err") return clipGet;
  void clipGet.value.length;
  const evs: DisplayEvent[] = surface.pollEvents();
  for (const ev of evs) {
    if (ev.kind === "resize") {
      void (ev.width + ev.height);
    } else if (ev.kind === "textInput") {
      void ev.text.length;
    }
  }
  await surface.present();
  return { kind: "ok", value: undefined };
}

export async function runFake(): Promise<number> {
  const fake = new FakeDisplay();
  const res: Result<FakeDisplaySurface, IoError> = await fake.open({ width: 64, height: 64 });
  if (res.kind === "err") return 0;
  await using s = res.value;
  await s.present();
  return s.presentCount;
}
`,
      "utf8",
    );

    for (const cfg of ["tsconfig.json", "tsconfig.bundler.json"]) {
      const res = spawnSync(process.execPath, [TSC_BIN, "-p", join(dir, cfg), "--noEmit"], {
        encoding: "utf8",
      });
      if (res.status !== 0) {
        throw new Error(`Consumer tsc (${cfg}) failed:\n${res.stdout}\n${res.stderr}`);
      }
      expect(res.status).toBe(0);
    }

    // TriadScript capability invariants (E5002 top-level, E4006 rt, E6002 contract, E5003 forge)
    const capCheckFile = join(dir, "display_caps.ts");
    writeFileSync(
      capCheckFile,
      `import { FakeDisplay, type Display } from "@kw4r3n/triad-display";
import { Result, requires } from "@kw4r3n/triad-core";

const TOP_DISPLAY: Display = new FakeDisplay();
void TOP_DISPLAY;

export async function badRt(display: Display): Promise<number> {
  "use rt";
  void display;
  return 0;
}

export function badContract(display: Display): boolean {
  requires(display.__triadDisplay);
  return true;
}

export function badForge(): Display {
  return {
    __triadCapability: true,
    __triadDisplay: true,
    open: async () => Result.err({ code: "E", message: "m" }),
  };
}
`,
      "utf8",
    );
    const codes = checkFile(capCheckFile).diagnostics.map((d) => d.code);
    expect(codes).toContain("E5002");
    expect(codes).toContain("E4006");
    expect(codes).toContain("E6002");
    expect(codes).toContain("E5003");
  });

  test("Browser target rejects @kw4r3n/triad-display/sdl with E4009 and bundles @kw4r3n/triad-display + @kw4r3n/triad-display/web cleanly", async () => {
    const dir = makeTempDir("triad-5b2-display-browser-");
    linkAllTriadPackages(dir);
    writeStrictConfig(dir);

    const sdlInBrowser = join(dir, "bad_sdl_browser.ts");
    writeFileSync(
      sdlInBrowser,
      `import type { HostCaps } from "@kw4r3n/triad-core";
import { createSdlDisplay } from "@kw4r3n/triad-display/sdl";
export function main(host: HostCaps): void {
  const disp = createSdlDisplay(host);
  void disp;
}
`,
      "utf8",
    );
    const badBuild = await buildProject({
      entryFile: sdlInBrowser,
      outDir: join(dir, "out-bad"),
      target: "browser",
      mode: "app",
      session: getSession(),
    });
    expect(badBuild.outputs).toEqual([]);
    expect(badBuild.diagnostics.some((d) => d.code === "E4009")).toBe(true);

    const webBrowserApp = join(dir, "web_display_app.ts");
    writeFileSync(
      webBrowserApp,
      `import type { HostCaps } from "@kw4r3n/triad-core";
import { FakeDisplay, type DisplayColor } from "@kw4r3n/triad-display";
import { createWebDisplay } from "@kw4r3n/triad-display/web";

export async function main(host: HostCaps): Promise<number> {
  const fake = new FakeDisplay();
  const fakeRes = await fake.open({ width: 32, height: 32 });
  if (fakeRes.kind === "err") return 1;
  await using fs = fakeRes.value;
  const col: DisplayColor = { r: 255, g: 128, b: 0, a: 255 };
  fs.clear(col);
  await fs.present();

  const web = createWebDisplay(host);
  const webRes = await web.open({ title: "Browser Display", width: 160, height: 120 });
  if (webRes.kind === "err") return 2;
  await using ws = webRes.value;
  ws.clear(col);
  ws.fillRect(2, 2, 10, 10, col);
  await ws.present();
  return 0;
}
`,
      "utf8",
    );

    const outDir = join(dir, "out-good");
    const built = await buildProject({
      entryFile: webBrowserApp,
      outDir,
      target: "browser",
      mode: "app",
      session: getSession(),
    });
    expect(built.diagnostics).toEqual([]);

    const appText = readFileSync(join(outDir, "app.js"), "utf8");
    expect(appText).not.toMatch(/["']node:/);

    // Execute built browser bundle against mock document
    const g = globalThis as Record<string, unknown>;
    const origDocDesc = Object.getOwnPropertyDescriptor(g, "document");
    const mockCanvas = createMockCanvasAndCtx();
    const appended: unknown[] = [];
    g["document"] = {
      title: "",
      body: {
        appendChild(node: unknown) {
          appended.push(node);
        },
      },
      getElementById: () => null,
      createElement: () => mockCanvas.canvas,
    };
    try {
      const mod = (await import(pathToFileURL(join(outDir, "app.js")).href)) as {
        start: () => Promise<{ app: { stop: () => Promise<void> }; result: number }>;
      };
      const started = await mod.start();
      try {
        expect(started.result).toBe(0);
        expect(appended).toEqual([mockCanvas.canvas]);
        expect(mockCanvas.getRemoved()).toBe(true);
      } finally {
        await started.app.stop();
      }
    } finally {
      if (origDocDesc) Object.defineProperty(g, "document", origDocDesc);
      else delete g["document"];
    }
  }, 45_000);
});
