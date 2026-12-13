import { Result, isTrap, type Js, type JsError } from "@kw4r3n/triad-core";
import { assertValidJsHost, type IoError } from "@kw4r3n/triad-std";
import {
  createValidatedDisplaySurface,
  errorToIoError,
  normalizeDisplayConfig,
  type Display,
  type DisplayColor,
  type DisplayConfig,
  type DisplayEvent,
  type DisplaySurface,
} from "./index.ts";

/** Options for creating a browser Canvas 2D display backend via `createWebDisplay`. */
export interface WebDisplayOptions {
  readonly canvas?: unknown;
  readonly container?: unknown;
}

interface WebStyleLike {
  imageRendering?: string;
  outline?: string;
  display?: string;
}

interface WebRectLike {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

interface WebImageDataLike {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8ClampedArray;
}

interface WebCanvas2DContextLike {
  fillStyle?: string;
  strokeStyle?: string;
  lineWidth?: number;
  font?: string;
  textBaseline?: string;
  textAlign?: string;
  imageSmoothingEnabled?: boolean;
  clearRect(x: number, y: number, w: number, h: number): void;
  fillRect(x: number, y: number, w: number, h: number): void;
  strokeRect(x: number, y: number, w: number, h: number): void;
  beginPath(): void;
  moveTo(x: number, y: number): void;
  lineTo(x: number, y: number): void;
  stroke(): void;
  fillText(text: string, x: number, y: number): void;
  createImageData?(w: number, h: number): WebImageDataLike;
  putImageData(imageData: WebImageDataLike, dx: number, dy: number): void;
  drawImage(image: WebCanvasLike, dx: number, dy: number, dw: number, dh: number): void;
}

interface WebEventTargetLike {
  addEventListener?(type: string, listener: (ev: never) => void, options?: { readonly passive?: boolean } | boolean): void;
  removeEventListener?(type: string, listener: (ev: never) => void): void;
}

interface WebCanvasLike extends WebEventTargetLike {
  id?: string;
  tabIndex?: number;
  width: number;
  height: number;
  readonly style?: WebStyleLike;
  readonly ownerDocument?: WebDocumentLike;
  getContext(contextId: "2d"): WebCanvas2DContextLike | null;
  getBoundingClientRect?(): WebRectLike;
  focus?(opts?: { readonly preventScroll?: boolean }): void;
  setPointerCapture?(pointerId: number): void;
  remove?(): void;
}

interface WebContainerLike {
  appendChild(node: WebCanvasLike): unknown;
}

interface WebDocumentLike {
  title?: string;
  readonly body?: WebContainerLike | null;
  getElementById?(id: string): WebContainerLike | null;
  createElement(tagName: string): WebCanvasLike | null;
}

interface WebPointerEventLike {
  readonly clientX: number;
  readonly clientY: number;
  readonly button: number;
  readonly buttons: number;
  readonly pointerId?: number;
  readonly target?: unknown;
}

interface WebWheelEventLike {
  readonly clientX: number;
  readonly clientY: number;
  readonly deltaX: number;
  readonly deltaY: number;
  preventDefault?(): void;
}

interface WebKeyboardEventLike {
  readonly key: string;
  readonly repeat?: boolean;
  readonly shiftKey?: boolean;
  readonly ctrlKey?: boolean;
  readonly altKey?: boolean;
  readonly metaKey?: boolean;
  readonly isComposing?: boolean;
  readonly target?: unknown;
  preventDefault?(): void;
}

interface WebCompositionEventLike {
  readonly data?: string;
  readonly target?: unknown;
}

interface WebClipboardLike {
  readText?(): Promise<string>;
  writeText?(text: string): Promise<void>;
}

interface WebNavigatorLike {
  readonly clipboard?: WebClipboardLike;
}

interface WebResizeObserverEntryLike {
  readonly contentRect?: {
    readonly width: number;
    readonly height: number;
  };
}

interface WebResizeObserverLike {
  observe(target: unknown): void;
  disconnect(): void;
}

interface WebWindowLike extends WebEventTargetLike {
  readonly innerWidth?: number;
  readonly innerHeight?: number;
}

interface WebDisplayGlobalLike {
  readonly document?: WebDocumentLike;
  readonly window?: WebWindowLike;
  readonly navigator?: WebNavigatorLike;
  readonly ResizeObserver?: new (
    cb: (entries: readonly WebResizeObserverEntryLike[]) => void,
  ) => WebResizeObserverLike;
  readonly ImageData?: new (width: number, height: number) => WebImageDataLike;
  readonly requestAnimationFrame?: (cb: (time: number) => void) => number;
  readonly setTimeout?: (cb: () => void, ms: number) => unknown;
  readonly clearTimeout?: (id: unknown) => void;
  readonly queueMicrotask?: (cb: () => void) => void;
}

function getWebGlobal(): WebDisplayGlobalLike {
  return globalThis as unknown as WebDisplayGlobalLike;
}

function rgbaCss(c: DisplayColor): string {
  return `rgba(${c.r},${c.g},${c.b},${c.a / 255})`;
}

function normalizeDomKey(k: string): string {
  if (k === " ") return "Space";
  if (k.length === 1 && k >= "A" && k <= "Z") return k.toLowerCase();
  return k;
}

function isPrintableTextKey(key: string): boolean {
  if (key.length === 0 || Array.from(key).length !== 1) return false;
  const cp = key.codePointAt(0);
  return cp !== undefined && cp >= 0x20 && cp !== 0x7f;
}

const INTERACTIVE_TAG_NAMES = new Set([
  "INPUT",
  "TEXTAREA",
  "SELECT",
  "BUTTON",
  "SUMMARY",
  "A",
]);

function isFormTarget(target: unknown): boolean {
  if (!target || typeof target !== "object") return false;
  if ((target as { readonly isContentEditable?: unknown }).isContentEditable === true) {
    return true;
  }
  const tag = (target as { readonly tagName?: unknown }).tagName;
  if (typeof tag !== "string") return false;
  return INTERACTIVE_TAG_NAMES.has(tag.toUpperCase());
}

function cleanupOwnedCanvas(canvas: WebCanvasLike, owned: boolean): void {
  if (!owned) return;
  try {
    canvas.remove?.();
  } catch {
    // ignore DOM removal failure during teardown
  }
}

/** Creates a `Display` capability backed by browser HTML Canvas 2D and DOM events. */
export function createWebDisplay(
  host: { readonly js: Js },
  opts?: WebDisplayOptions,
): Display {
  const js = assertValidJsHost(host, "createWebDisplay");

  return {
    __triadCapability: true,
    __triadDisplay: true,

    async open(config: DisplayConfig): Promise<Result<DisplaySurface, IoError>> {
      const cfgRes = normalizeDisplayConfig(config, "Display.open");
      if (cfgRes.kind === "err") return cfgRes;
      const { title, width, height, resizable } = cfgRes.value;

      const hasCallerCanvas = opts !== undefined && opts.canvas !== undefined;
      let owned = false;
      let canvas: WebCanvasLike;

      if (hasCallerCanvas) {
        if (
          opts.canvas === null ||
          typeof opts.canvas !== "object" ||
          typeof (opts.canvas as WebCanvasLike).getContext !== "function"
        ) {
          return Result.err({
            code: "EINVAL",
            message: "Display.open: options.canvas must expose getContext('2d')",
          });
        }
        canvas = opts.canvas as WebCanvasLike;
      } else {
        const doc = getWebGlobal().document;
        if (!doc || typeof doc !== "object" || typeof doc.createElement !== "function") {
          return Result.err({
            code: "ENOTSUP",
            message: "Display.open: global document is unavailable",
          });
        }

        let createdForCleanup: WebCanvasLike | undefined;
        let createRes: Result<Result<WebCanvasLike, IoError>, JsError>;
        try {
          createRes = js.try<Result<WebCanvasLike, IoError>>(() => {
            const hasExplicitContainer = opts !== undefined && opts.container !== undefined;
            const container = hasExplicitContainer
              ? opts.container
              : (doc.getElementById?.("app") ?? doc.body);
            if (
              !container ||
              typeof container !== "object" ||
              typeof (container as WebContainerLike).appendChild !== "function"
            ) {
              return Result.err({
                code: hasExplicitContainer ? "EINVAL" : "EIO",
                message: "Display.open: no DOM container available",
              });
            }

            const created = doc.createElement("canvas");
            if (!created || typeof created !== "object" || typeof created.getContext !== "function") {
              return Result.err({
                code: "EIO",
                message: "Display.open: failed to create canvas element",
              });
            }
            created.id = "triad-canvas";
            created.tabIndex = 0;
            if (created.style && typeof created.style === "object") {
              created.style.imageRendering = "pixelated";
              created.style.outline = "none";
              created.style.display = "block";
            }
            (container as WebContainerLike).appendChild(created);
            createdForCleanup = created;
            owned = true;
            if (config.title !== undefined && "title" in doc) {
              try {
                doc.title = title;
              } catch (e) {
                if (isTrap(e)) throw e;
              }
            }
            return Result.ok(created);
          });
        } catch (e) {
          if (createdForCleanup) {
            cleanupOwnedCanvas(createdForCleanup, owned);
          }
          throw e;
        }

        if (createRes.kind === "err") {
          return Result.err(errorToIoError(createRes.error));
        }
        if (createRes.value.kind === "err") {
          return createRes.value;
        }
        canvas = createRes.value.value;
      }

      let ctxRes: Result<WebCanvas2DContextLike | null, JsError>;
      try {
        ctxRes = js.try(() => {
          canvas.width = width;
          canvas.height = height;
          return canvas.getContext("2d");
        });
      } catch (e) {
        cleanupOwnedCanvas(canvas, owned);
        throw e;
      }

      if (ctxRes.kind === "err") {
        cleanupOwnedCanvas(canvas, owned);
        return Result.err(errorToIoError(ctxRes.error));
      }

      const ctx = ctxRes.value;
      if (!ctx || typeof ctx !== "object") {
        cleanupOwnedCanvas(canvas, owned);
        return Result.err({
          code: "EIO",
          message: "Display.open: failed to create 2D context",
        });
      }

      const queue: DisplayEvent[] = [];
      let closed = false;
      let curWidth = width;
      let curHeight = height;
      let pointerDownActive = false;
      let tmpCanvas: WebCanvasLike | null = null;
      let tmpCtx: WebCanvas2DContextLike | null = null;
      let tmpImageData: WebImageDataLike | undefined;
      let finishPendingPresent: (() => void) | undefined;
      let resizeObserver: WebResizeObserverLike | undefined;

      const toCoords = (ev: { readonly clientX: number; readonly clientY: number }): {
        readonly x: number;
        readonly y: number;
      } => {
        if (typeof canvas.getBoundingClientRect === "function") {
          const rect = canvas.getBoundingClientRect();
          const rw = rect.width > 0 ? rect.width : curWidth;
          const rh = rect.height > 0 ? rect.height : curHeight;
          return {
            x: ((ev.clientX - rect.left) / rw) * curWidth,
            y: ((ev.clientY - rect.top) / rh) * curHeight,
          };
        }
        return { x: ev.clientX, y: ev.clientY };
      };

      const onPointerDown = (ev: WebPointerEventLike): void => {
        if (closed) return;
        try {
          canvas.focus?.({ preventScroll: true });
        } catch {
          // ignore focus rejection
        }
        if (typeof ev.pointerId === "number") {
          try {
            canvas.setPointerCapture?.(ev.pointerId);
          } catch {
            // ignore unsupported pointer capture
          }
        }
        pointerDownActive = true;
        const p = toCoords(ev);
        queue.push({ kind: "pointerDown", x: p.x, y: p.y, button: (ev.button ?? 0) & 0xff });
      };

      const onPointerMove = (ev: WebPointerEventLike): void => {
        if (closed) return;
        const p = toCoords(ev);
        queue.push({ kind: "pointerMove", x: p.x, y: p.y, buttons: (ev.buttons ?? 0) & 0xff });
      };

      const onPointerUp = (ev: WebPointerEventLike): void => {
        if (closed) return;
        if (!pointerDownActive && ev.target !== canvas) return;
        pointerDownActive = false;
        const p = toCoords(ev);
        queue.push({ kind: "pointerUp", x: p.x, y: p.y, button: (ev.button ?? 0) & 0xff });
      };

      const onWheel = (ev: WebWheelEventLike): void => {
        if (closed) return;
        ev.preventDefault?.();
        const p = toCoords(ev);
        queue.push({ kind: "wheel", x: p.x, y: p.y, dx: ev.deltaX, dy: ev.deltaY });
      };

      const onKeyDown = (ev: WebKeyboardEventLike): void => {
        if (closed || isFormTarget(ev.target)) return;
        const key = normalizeDomKey(ev.key);
        if (key === "Space" || key.startsWith("Arrow")) {
          ev.preventDefault?.();
        }
        queue.push({
          kind: "keyDown",
          key,
          repeat: Boolean(ev.repeat),
          shift: Boolean(ev.shiftKey),
          ctrl: Boolean(ev.ctrlKey),
          alt: Boolean(ev.altKey),
        });
        if (
          !ev.ctrlKey &&
          !ev.altKey &&
          !ev.metaKey &&
          !ev.isComposing &&
          typeof ev.key === "string" &&
          isPrintableTextKey(ev.key)
        ) {
          queue.push({ kind: "textInput", text: ev.key });
        }
      };

      const onKeyUp = (ev: WebKeyboardEventLike): void => {
        if (closed || isFormTarget(ev.target)) return;
        queue.push({
          kind: "keyUp",
          key: normalizeDomKey(ev.key),
          shift: Boolean(ev.shiftKey),
          ctrl: Boolean(ev.ctrlKey),
          alt: Boolean(ev.altKey),
        });
      };

      const onCompositionEnd = (ev: WebCompositionEventLike): void => {
        if (closed || isFormTarget(ev.target)) return;
        if (typeof ev.data === "string" && ev.data.length > 0) {
          queue.push({ kind: "textInput", text: ev.data });
        }
      };

      const applyResize = (rawW: number, rawH: number): void => {
        if (closed || !Number.isFinite(rawW) || !Number.isFinite(rawH) || rawW <= 0 || rawH <= 0) {
          return;
        }
        const nextW = Math.max(1, Math.min(16384, Math.round(rawW)));
        const nextH = Math.max(1, Math.min(16384, Math.round(rawH)));
        if (nextW === curWidth && nextH === curHeight) return;
        curWidth = nextW;
        curHeight = nextH;
        canvas.width = nextW;
        canvas.height = nextH;
        queue.push({ kind: "resize", width: nextW, height: nextH });
      };

      const onResize = (): void => {
        if (closed) return;
        const rect = typeof canvas.getBoundingClientRect === "function" ? canvas.getBoundingClientRect() : undefined;
        if (rect && rect.width > 0 && rect.height > 0) {
          applyResize(rect.width, rect.height);
          return;
        }
        const curW = getWebGlobal().window;
        if (curW && typeof curW.innerWidth === "number" && typeof curW.innerHeight === "number") {
          applyResize(curW.innerWidth, curW.innerHeight);
        }
      };

      const onPageHide = (): void => {
        if (closed) return;
        queue.push({ kind: "close" });
        finishPendingPresent?.();
      };
      const g = getWebGlobal();
      const winTarget: WebEventTargetLike =
        g.window !== undefined && typeof g.window.addEventListener === "function"
          ? g.window
          : canvas;

      canvas.addEventListener?.("pointerdown", onPointerDown as (ev: never) => void);
      canvas.addEventListener?.("pointermove", onPointerMove as (ev: never) => void);
      canvas.addEventListener?.("wheel", onWheel as (ev: never) => void, { passive: false });
      winTarget.addEventListener?.("pointerup", onPointerUp as (ev: never) => void);
      winTarget.addEventListener?.("keydown", onKeyDown as (ev: never) => void);
      winTarget.addEventListener?.("keyup", onKeyUp as (ev: never) => void);
      winTarget.addEventListener?.("compositionend", onCompositionEnd as (ev: never) => void);
      winTarget.addEventListener?.("pagehide", onPageHide as (ev: never) => void);
      if (resizable) {
        winTarget.addEventListener?.("resize", onResize as (ev: never) => void);
        if (typeof g.ResizeObserver === "function") {
          resizeObserver = new g.ResizeObserver((entries) => {
            if (closed) return;
            const last = entries[entries.length - 1];
            const rect = last?.contentRect;
            if (rect) {
              applyResize(rect.width, rect.height);
            }
          });
          resizeObserver.observe(canvas);
        }
      }

      const close = async (): Promise<void> => {
        if (closed) return;
        closed = true;
        finishPendingPresent?.();
        queue.length = 0;
        canvas.removeEventListener?.("pointerdown", onPointerDown as (ev: never) => void);
        canvas.removeEventListener?.("pointermove", onPointerMove as (ev: never) => void);
        canvas.removeEventListener?.("wheel", onWheel as (ev: never) => void);
        winTarget.removeEventListener?.("pointerup", onPointerUp as (ev: never) => void);
        winTarget.removeEventListener?.("keydown", onKeyDown as (ev: never) => void);
        winTarget.removeEventListener?.("keyup", onKeyUp as (ev: never) => void);
        winTarget.removeEventListener?.("compositionend", onCompositionEnd as (ev: never) => void);
        winTarget.removeEventListener?.("pagehide", onPageHide as (ev: never) => void);
        if (resizable) {
          winTarget.removeEventListener?.("resize", onResize as (ev: never) => void);
          resizeObserver?.disconnect();
          resizeObserver = undefined;
        }
        cleanupOwnedCanvas(canvas, owned);
        tmpCanvas = null;
        tmpCtx = null;
        tmpImageData = undefined;
      };

      return Result.ok(
        createValidatedDisplaySurface({
          width,
          height,
          getWidth: () => curWidth,
          getHeight: () => curHeight,
          isClosed: () => closed,
          clear(c) {
            ctx.clearRect(0, 0, curWidth, curHeight);
            if (c.a > 0) {
              ctx.fillStyle = rgbaCss(c);
              ctx.fillRect(0, 0, curWidth, curHeight);
            }
          },
          fillRect(x, y, w, h, c) {
            ctx.fillStyle = rgbaCss(c);
            ctx.fillRect(x, y, w, h);
          },
          strokeRect(x, y, w, h, c) {
            ctx.strokeStyle = rgbaCss(c);
            ctx.lineWidth = 1;
            ctx.strokeRect(x + 0.5, y + 0.5, Math.max(0, w - 1), Math.max(0, h - 1));
          },
          drawLine(x1, y1, x2, y2, c) {
            ctx.strokeStyle = rgbaCss(c);
            ctx.lineWidth = 1;
            ctx.beginPath();
            ctx.moveTo(x1 + 0.5, y1 + 0.5);
            ctx.lineTo(x2 + 0.5, y2 + 0.5);
            ctx.stroke();
          },
          drawText(x, y, text, c) {
            ctx.font = "12px ui-monospace, SFMono-Regular, Menlo, monospace";
            ctx.textBaseline = "top";
            ctx.textAlign = "left";
            ctx.fillStyle = rgbaCss(c);
            ctx.fillText(text, x, y);
          },
          blitRgba(pixels, srcWidth, srcHeight, dstX, dstY, dstW, dstH) {
            if (!tmpCanvas) {
              const doc = canvas.ownerDocument ?? getWebGlobal().document;
              if (!doc || typeof doc.createElement !== "function") return;
              tmpCanvas = doc.createElement("canvas");
              tmpCtx = tmpCanvas?.getContext("2d") ?? null;
            }
            if (!tmpCanvas || !tmpCtx) return;

            if (tmpCanvas.width !== srcWidth || tmpCanvas.height !== srcHeight) {
              tmpCanvas.width = srcWidth;
              tmpCanvas.height = srcHeight;
              tmpImageData = undefined;
            }

            const needed = srcWidth * srcHeight * 4;
            if (!tmpImageData || tmpImageData.width !== srcWidth || tmpImageData.height !== srcHeight) {
              if (typeof tmpCtx.createImageData === "function") {
                tmpImageData = tmpCtx.createImageData(srcWidth, srcHeight);
              } else {
                const imgCtor = getWebGlobal().ImageData;
                tmpImageData =
                  typeof imgCtor === "function"
                    ? new imgCtor(srcWidth, srcHeight)
                    : { width: srcWidth, height: srcHeight, data: new Uint8ClampedArray(needed) };
              }
            }

            tmpImageData.data.set(pixels.subarray(0, needed));
            tmpCtx.putImageData(tmpImageData, 0, 0);
            const prevSmoothing = ctx.imageSmoothingEnabled;
            ctx.imageSmoothingEnabled = false;
            ctx.drawImage(tmpCanvas, dstX, dstY, dstW, dstH);
            if (typeof prevSmoothing === "boolean") {
              ctx.imageSmoothingEnabled = prevSmoothing;
            }
          },
          present() {
            return new Promise<void>((resolve) => {
              const curGlobal = getWebGlobal();
              let done = false;
              let timer: unknown;
              const finish = (): void => {
                if (done) return;
                done = true;
                if (finishPendingPresent === finish) {
                  finishPendingPresent = undefined;
                }
                if (timer !== undefined && typeof curGlobal.clearTimeout === "function") {
                  curGlobal.clearTimeout(timer);
                }
                resolve();
              };
              finishPendingPresent = finish;
              if (typeof curGlobal.requestAnimationFrame === "function") {
                if (typeof curGlobal.setTimeout === "function") {
                  timer = curGlobal.setTimeout(finish, 50);
                }
                curGlobal.requestAnimationFrame(finish);
              } else if (typeof curGlobal.queueMicrotask === "function") {
                curGlobal.queueMicrotask(finish);
              } else {
                Promise.resolve().then(finish);
              }
            });
          },
          pollEvents: () => queue.splice(0),
          async getClipboardText() {
            const clip = getWebGlobal().navigator?.clipboard;
            if (!clip || typeof clip.readText !== "function") {
              return Result.err({
                code: "ENOTSUP",
                message: "DisplaySurface.getClipboardText: navigator.clipboard.readText is unavailable",
              });
            }
            try {
              const text = await clip.readText();
              return Result.ok(typeof text === "string" ? text : "");
            } catch (e) {
              if (isTrap(e)) throw e;
              return Result.err(errorToIoError(e));
            }
          },
          async setClipboardText(text: string) {
            const clip = getWebGlobal().navigator?.clipboard;
            if (!clip || typeof clip.writeText !== "function") {
              return Result.err({
                code: "ENOTSUP",
                message: "DisplaySurface.setClipboardText: navigator.clipboard.writeText is unavailable",
              });
            }
            try {
              await clip.writeText(text);
              return Result.ok(undefined);
            } catch (e) {
              if (isTrap(e)) throw e;
              return Result.err(errorToIoError(e));
            }
          },
          close,
        }),
      );
    },
  };
}
