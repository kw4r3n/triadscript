import { Result } from "@triad/core";
import type {
  Clock,
  DirEntry,
  FileStat,
  Fs,
  IoError,
  Log,
  Proc,
  ProcOptions,
  ProcOutput,
  Random,
} from "./types.ts";

// Pure ES2024 UTF-8 codec so @triad/std stays free of DOM (`TextEncoder`) and Node (`Buffer`) globals.
function encodeUtf8(text: string): Uint8Array {
  const out: number[] = [];
  for (let i = 0; i < text.length; i += 1) {
    const c1 = text.charCodeAt(i);
    if (c1 < 0x80) {
      out.push(c1);
    } else if (c1 < 0x800) {
      out.push(0xc0 | (c1 >> 6), 0x80 | (c1 & 0x3f));
    } else if (c1 >= 0xd800 && c1 <= 0xdbff) {
      const c2 = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
      if (c2 >= 0xdc00 && c2 <= 0xdfff) {
        const cp = 0x10000 + ((c1 - 0xd800) << 10) + (c2 - 0xdc00);
        out.push(
          0xf0 | (cp >> 18),
          0x80 | ((cp >> 12) & 0x3f),
          0x80 | ((cp >> 6) & 0x3f),
          0x80 | (cp & 0x3f),
        );
        i += 1;
      } else {
        out.push(0xef, 0xbf, 0xbd);
      }
    } else if (c1 >= 0xdc00 && c1 <= 0xdfff) {
      out.push(0xef, 0xbf, 0xbd);
    } else {
      out.push(0xe0 | (c1 >> 12), 0x80 | ((c1 >> 6) & 0x3f), 0x80 | (c1 & 0x3f));
    }
  }
  return new Uint8Array(out);
}

function decodeUtf8(bytes: Uint8Array): string {
  const chunks: string[] = [];
  let units: number[] = [];
  const flushUnits = (): void => {
    if (units.length > 0) {
      chunks.push(String.fromCharCode(...units));
      units = [];
    }
  };
  const pushCodePoint = (cp: number): void => {
    if (cp <= 0xffff) {
      units.push(cp);
    } else {
      const adj = cp - 0x10000;
      units.push(0xd800 + (adj >> 10), 0xdc00 + (adj & 0x3ff));
    }
    if (units.length >= 4096) flushUnits();
  };

  let i = 0;
  while (i < bytes.length) {
    const b0 = bytes[i]!;
    if (b0 < 0x80) {
      pushCodePoint(b0);
      i += 1;
    } else if (b0 >= 0xc2 && b0 <= 0xdf) {
      const b1 = i + 1 < bytes.length ? bytes[i + 1]! : -1;
      if (b1 >= 0x80 && b1 <= 0xbf) {
        pushCodePoint(((b0 & 0x1f) << 6) | (b1 & 0x3f));
        i += 2;
      } else {
        pushCodePoint(0xfffd);
        i += 1;
      }
    } else if (b0 >= 0xe0 && b0 <= 0xef) {
      const b1 = i + 1 < bytes.length ? bytes[i + 1]! : -1;
      const b1Min = b0 === 0xe0 ? 0xa0 : 0x80;
      const b1Max = b0 === 0xed ? 0x9f : 0xbf;
      if (b1 < b1Min || b1 > b1Max) {
        pushCodePoint(0xfffd);
        i += 1;
        continue;
      }
      const b2 = i + 2 < bytes.length ? bytes[i + 2]! : -1;
      if (b2 < 0x80 || b2 > 0xbf) {
        pushCodePoint(0xfffd);
        i += 2;
        continue;
      }
      pushCodePoint(((b0 & 0x0f) << 12) | ((b1 & 0x3f) << 6) | (b2 & 0x3f));
      i += 3;
    } else if (b0 >= 0xf0 && b0 <= 0xf4) {
      const b1 = i + 1 < bytes.length ? bytes[i + 1]! : -1;
      const b1Min = b0 === 0xf0 ? 0x90 : 0x80;
      const b1Max = b0 === 0xf4 ? 0x8f : 0xbf;
      if (b1 < b1Min || b1 > b1Max) {
        pushCodePoint(0xfffd);
        i += 1;
        continue;
      }
      const b2 = i + 2 < bytes.length ? bytes[i + 2]! : -1;
      if (b2 < 0x80 || b2 > 0xbf) {
        pushCodePoint(0xfffd);
        i += 2;
        continue;
      }
      const b3 = i + 3 < bytes.length ? bytes[i + 3]! : -1;
      if (b3 < 0x80 || b3 > 0xbf) {
        pushCodePoint(0xfffd);
        i += 3;
        continue;
      }
      pushCodePoint(((b0 & 0x07) << 18) | ((b1 & 0x3f) << 12) | ((b2 & 0x3f) << 6) | (b3 & 0x3f));
      i += 4;
    } else {
      pushCodePoint(0xfffd);
      i += 1;
    }
  }
  flushUnits();
  return chunks.join("");
}

interface FakeFileNode {
  readonly kind: "file";
  data: Uint8Array;
  mtimeMs: number;
}

interface FakeDirNode {
  readonly kind: "dir";
  readonly children: Map<string, FakeNode>;
  mtimeMs: number;
}

type FakeNode = FakeFileNode | FakeDirNode;

function parsePathSegments(rawPath: string): string[] | undefined {
  if (rawPath.length === 0) return undefined;
  const segs: string[] = [];
  for (const part of rawPath.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (segs.length > 0) segs.pop();
    } else {
      segs.push(part);
    }
  }
  return segs;
}

function sameSegments(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function isStrictPrefix(prefix: readonly string[], full: readonly string[]): boolean {
  if (prefix.length >= full.length) return false;
  for (let i = 0; i < prefix.length; i += 1) {
    if (prefix[i] !== full[i]) return false;
  }
  return true;
}

export interface FakeFsOptions {
  readonly files?: Readonly<Record<string, string | Uint8Array>>;
  readonly clock?: Clock;
}

export class FakeFs implements Fs {
  readonly __triadCapability = true as const;
  readonly #root: FakeDirNode;
  readonly #clock: Clock | undefined;
  #seq = 0;

  constructor(opts?: FakeFsOptions) {
    this.#clock = opts?.clock;
    this.#root = { kind: "dir", children: new Map(), mtimeMs: this.#nextMtime() };
    if (opts?.files) {
      for (const [path, content] of Object.entries(opts.files)) {
        const segs = parsePathSegments(path);
        if (!segs || segs.length === 0) continue;
        const parentPath = `/${segs.slice(0, -1).join("/")}`;
        if (segs.length > 1) {
          this.mkdir(parentPath, { recursive: true });
        }
        if (typeof content === "string") {
          this.writeText(path, content);
        } else {
          this.writeBytes(path, content);
        }
      }
    }
  }

  #nextMtime(): number {
    return this.#clock ? this.#clock.nowMs() : ++this.#seq;
  }

  #resolveNode(
    rawPath: string,
    segs: readonly string[],
  ): { readonly ok: true; readonly node: FakeNode } | { readonly ok: false; readonly error: IoError } {
    let cur: FakeNode = this.#root;
    for (const seg of segs) {
      if (cur.kind !== "dir") {
        return { ok: false, error: { code: "ENOTDIR", message: `ENOTDIR: not a directory, '${rawPath}'` } };
      }
      const next = cur.children.get(seg);
      if (!next) {
        return {
          ok: false,
          error: { code: "ENOENT", message: `ENOENT: no such file or directory, '${rawPath}'` },
        };
      }
      cur = next;
    }
    return { ok: true, node: cur };
  }

  #resolveParent(
    rawPath: string,
    segs: readonly string[],
  ):
    | { readonly ok: true; readonly parent: FakeDirNode; readonly name: string }
    | { readonly ok: false; readonly error: IoError } {
    const parentSegs = segs.slice(0, -1);
    const name = segs[segs.length - 1]!;
    const parentRes = this.#resolveNode(rawPath, parentSegs);
    if (!parentRes.ok) return parentRes;
    if (parentRes.node.kind !== "dir") {
      return { ok: false, error: { code: "ENOTDIR", message: `ENOTDIR: not a directory, '${rawPath}'` } };
    }
    return { ok: true, parent: parentRes.node, name };
  }

  #writeRaw(path: string, bytes: Uint8Array): Result<void, IoError> {
    const segs = parsePathSegments(path);
    if (!segs) {
      return Result.err({ code: "ENOENT", message: "ENOENT: no such file or directory, ''" });
    }
    if (segs.length === 0) {
      return Result.err({
        code: "EISDIR",
        message: `EISDIR: illegal operation on a directory, '${path}'`,
      });
    }
    const parentRes = this.#resolveParent(path, segs);
    if (!parentRes.ok) return Result.err(parentRes.error);
    const existing = parentRes.parent.children.get(parentRes.name);
    if (existing && existing.kind === "dir") {
      return Result.err({
        code: "EISDIR",
        message: `EISDIR: illegal operation on a directory, '${path}'`,
      });
    }
    const now = this.#nextMtime();
    const copy = new Uint8Array(bytes);
    if (existing) {
      existing.data = copy;
      existing.mtimeMs = now;
    } else {
      parentRes.parent.children.set(parentRes.name, { kind: "file", data: copy, mtimeMs: now });
    }
    parentRes.parent.mtimeMs = now;
    return Result.ok(undefined);
  }

  readText(path: string): Result<string, IoError> {
    const bytes = this.readBytes(path);
    if (bytes.kind === "err") return bytes;
    return Result.ok(decodeUtf8(bytes.value));
  }

  writeText(path: string, text: string): Result<void, IoError> {
    return this.#writeRaw(path, encodeUtf8(text));
  }

  writeTextAtomic(path: string, text: string): Result<void, IoError> {
    return this.#writeRaw(path, encodeUtf8(text));
  }

  readBytes(path: string): Result<Uint8Array, IoError> {
    const segs = parsePathSegments(path);
    if (!segs) {
      return Result.err({ code: "ENOENT", message: "ENOENT: no such file or directory, ''" });
    }
    const res = this.#resolveNode(path, segs);
    if (!res.ok) return Result.err(res.error);
    if (res.node.kind !== "file") {
      return Result.err({
        code: "EISDIR",
        message: `EISDIR: illegal operation on a directory, '${path}'`,
      });
    }
    return Result.ok(new Uint8Array(res.node.data));
  }

  writeBytes(path: string, data: Uint8Array): Result<void, IoError> {
    return this.#writeRaw(path, data);
  }

  writeBytesAtomic(path: string, data: Uint8Array): Result<void, IoError> {
    return this.#writeRaw(path, data);
  }

  exists(path: string): boolean {
    const segs = parsePathSegments(path);
    if (!segs) return false;
    return this.#resolveNode(path, segs).ok;
  }

  stat(path: string): Result<FileStat, IoError> {
    const segs = parsePathSegments(path);
    if (!segs) {
      return Result.err({ code: "ENOENT", message: "ENOENT: no such file or directory, ''" });
    }
    const res = this.#resolveNode(path, segs);
    if (!res.ok) return Result.err(res.error);
    if (res.node.kind === "file") {
      return Result.ok({
        kind: "file",
        size: BigInt(res.node.data.byteLength),
        mtimeMs: res.node.mtimeMs,
      });
    }
    return Result.ok({
      kind: "dir",
      size: 0n,
      mtimeMs: res.node.mtimeMs,
    });
  }

  readDir(path: string): Result<DirEntry[], IoError> {
    const segs = parsePathSegments(path);
    if (!segs) {
      return Result.err({ code: "ENOENT", message: "ENOENT: no such file or directory, ''" });
    }
    const res = this.#resolveNode(path, segs);
    if (!res.ok) return Result.err(res.error);
    if (res.node.kind !== "dir") {
      return Result.err({ code: "ENOTDIR", message: `ENOTDIR: not a directory, '${path}'` });
    }
    const entries: DirEntry[] = [];
    for (const [name, node] of res.node.children.entries()) {
      entries.push({ name, kind: node.kind });
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    return Result.ok(entries);
  }

  mkdir(path: string, opts?: { readonly recursive?: boolean }): Result<void, IoError> {
    const segs = parsePathSegments(path);
    if (!segs) {
      return Result.err({ code: "ENOENT", message: "ENOENT: no such file or directory, ''" });
    }
    const recursive = opts?.recursive === true;
    if (segs.length === 0) {
      if (recursive) return Result.ok(undefined);
      return Result.err({ code: "EEXIST", message: `EEXIST: file already exists, mkdir '${path}'` });
    }
    if (!recursive) {
      const parentRes = this.#resolveParent(path, segs);
      if (!parentRes.ok) return Result.err(parentRes.error);
      if (parentRes.parent.children.has(parentRes.name)) {
        return Result.err({
          code: "EEXIST",
          message: `EEXIST: file already exists, mkdir '${path}'`,
        });
      }
      const now = this.#nextMtime();
      parentRes.parent.children.set(parentRes.name, {
        kind: "dir",
        children: new Map(),
        mtimeMs: now,
      });
      parentRes.parent.mtimeMs = now;
      return Result.ok(undefined);
    }

    let cur = this.#root;
    for (let i = 0; i < segs.length; i += 1) {
      const seg = segs[i]!;
      const child = cur.children.get(seg);
      if (!child) {
        const now = this.#nextMtime();
        const dirNode: FakeDirNode = { kind: "dir", children: new Map(), mtimeMs: now };
        cur.children.set(seg, dirNode);
        cur.mtimeMs = now;
        cur = dirNode;
      } else if (child.kind !== "dir") {
        if (i === segs.length - 1) {
          return Result.err({
            code: "EEXIST",
            message: `EEXIST: file already exists, mkdir '${path}'`,
          });
        }
        return Result.err({ code: "ENOTDIR", message: `ENOTDIR: not a directory, '${path}'` });
      } else {
        cur = child;
      }
    }
    return Result.ok(undefined);
  }

  remove(path: string, opts?: { readonly recursive?: boolean }): Result<void, IoError> {
    const segs = parsePathSegments(path);
    if (!segs) {
      return Result.err({ code: "ENOENT", message: "ENOENT: no such file or directory, ''" });
    }
    if (segs.length === 0) {
      return Result.err({
        code: "EBUSY",
        message: `EBUSY: resource busy or locked, cannot remove root '${path}'`,
      });
    }
    const parentRes = this.#resolveParent(path, segs);
    if (!parentRes.ok) return Result.err(parentRes.error);
    const target = parentRes.parent.children.get(parentRes.name);
    if (!target) {
      return Result.err({
        code: "ENOENT",
        message: `ENOENT: no such file or directory, '${path}'`,
      });
    }
    if (target.kind === "dir" && opts?.recursive !== true) {
      return Result.err({
        code: "EISDIR",
        message: `EISDIR: path is a directory, '${path}'`,
      });
    }
    parentRes.parent.children.delete(parentRes.name);
    parentRes.parent.mtimeMs = this.#nextMtime();
    return Result.ok(undefined);
  }

  rename(from: string, to: string): Result<void, IoError> {
    const fromSegs = parsePathSegments(from);
    if (!fromSegs) {
      return Result.err({ code: "ENOENT", message: "ENOENT: no such file or directory, ''" });
    }
    const toSegs = parsePathSegments(to);
    if (!toSegs) {
      return Result.err({ code: "ENOENT", message: "ENOENT: no such file or directory, ''" });
    }
    if (fromSegs.length === 0 || toSegs.length === 0) {
      return Result.err({
        code: "EBUSY",
        message: `EBUSY: cannot rename root directory '${from}' -> '${to}'`,
      });
    }
    const srcParent = this.#resolveParent(from, fromSegs);
    if (!srcParent.ok) return Result.err(srcParent.error);
    const srcNode = srcParent.parent.children.get(srcParent.name);
    if (!srcNode) {
      return Result.err({
        code: "ENOENT",
        message: `ENOENT: no such file or directory, '${from}'`,
      });
    }
    if (sameSegments(fromSegs, toSegs)) {
      return Result.ok(undefined);
    }
    if (srcNode.kind === "dir" && isStrictPrefix(fromSegs, toSegs)) {
      return Result.err({
        code: "EINVAL",
        message: `EINVAL: cannot rename directory inside itself '${from}' -> '${to}'`,
      });
    }
    const dstParent = this.#resolveParent(to, toSegs);
    if (!dstParent.ok) return Result.err(dstParent.error);
    const dstNode = dstParent.parent.children.get(dstParent.name);
    if (dstNode) {
      if (srcNode.kind === "file" && dstNode.kind === "dir") {
        return Result.err({
          code: "EISDIR",
          message: `EISDIR: illegal operation on a directory, '${to}'`,
        });
      }
      if (srcNode.kind === "dir" && dstNode.kind === "file") {
        return Result.err({ code: "ENOTDIR", message: `ENOTDIR: not a directory, '${to}'` });
      }
      if (srcNode.kind === "dir" && dstNode.kind === "dir" && dstNode.children.size > 0) {
        return Result.err({
          code: "ENOTEMPTY",
          message: `ENOTEMPTY: directory not empty, '${to}'`,
        });
      }
    }
    const now = this.#nextMtime();
    srcParent.parent.children.delete(srcParent.name);
    srcParent.parent.mtimeMs = now;
    dstParent.parent.children.set(dstParent.name, srcNode);
    dstParent.parent.mtimeMs = now;
    return Result.ok(undefined);
  }
}

export type FakeProcHandler = (
  program: string,
  args: readonly string[],
  opts?: ProcOptions,
) => Promise<Result<ProcOutput, IoError>> | Result<ProcOutput, IoError>;

export interface FakeProcCall {
  readonly program: string;
  readonly args: readonly string[];
  readonly opts?: ProcOptions;
}

export interface FakeProcOptions {
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly args?: readonly string[];
  readonly onRun?: FakeProcHandler;
}

export class FakeProc implements Proc {
  readonly __triadCapability = true as const;
  readonly calls: FakeProcCall[] = [];
  readonly #env = new Map<string, string>();
  #cwd: string;
  #args: string[];
  #handler: FakeProcHandler | undefined;

  constructor(opts?: FakeProcOptions) {
    this.#cwd = opts?.cwd ?? "/";
    this.#args = opts?.args ? [...opts.args] : [];
    this.#handler = opts?.onRun;
    if (opts?.env) {
      for (const [k, v] of Object.entries(opts.env)) {
        this.#env.set(k, v);
      }
    }
  }

  setHandler(handler: FakeProcHandler): void {
    this.#handler = handler;
  }

  setEnv(name: string, value: string | undefined): void {
    if (value === undefined) {
      this.#env.delete(name);
    } else {
      this.#env.set(name, value);
    }
  }

  setCwd(cwd: string): void {
    this.#cwd = cwd;
  }

  setArgs(args: readonly string[]): void {
    this.#args = [...args];
  }

  async run(
    program: string,
    args: readonly string[],
    opts?: ProcOptions,
  ): Promise<Result<ProcOutput, IoError>> {
    this.calls.push({
      program,
      args: [...args],
      ...(opts !== undefined ? { opts } : {}),
    });
    if (program.length === 0) {
      return Result.err({ code: "EINVAL", message: "Proc.run: empty program" });
    }
    if (opts?.timeoutMs !== undefined && (!Number.isFinite(opts.timeoutMs) || opts.timeoutMs < 0)) {
      return Result.err({
        code: "EINVAL",
        message: `Proc.run: invalid timeoutMs ${opts.timeoutMs}`,
      });
    }
    if (!this.#handler) {
      return Result.err({
        code: "ENOENT",
        message: `FakeProc: no handler configured for '${program}'`,
      });
    }
    return await this.#handler(program, args, opts);
  }

  env(name: string): string | undefined {
    return this.#env.get(name);
  }

  cwd(): string {
    return this.#cwd;
  }

  args(): readonly string[] {
    return [...this.#args];
  }
}

export class FakeClock implements Clock {
  readonly __triadCapability = true as const;
  #nowMs: number;

  constructor(startMs = 0) {
    this.#nowMs = Number.isFinite(startMs) ? startMs : 0;
  }

  nowMs(): number {
    return this.#nowMs;
  }

  advance(ms: number): void {
    if (Number.isFinite(ms) && ms > 0) {
      this.#nowMs += ms;
    }
  }

  async sleep(ms: number): Promise<void> {
    if (Number.isFinite(ms) && ms > 0) {
      this.#nowMs += ms;
    }
  }
}

export class SeededRandom implements Random {
  readonly __triadCapability = true as const;
  #state: number;

  constructor(seed = 0x9e3779b9) {
    this.#state = seed >>> 0;
  }

  nextU32(): number {
    this.#state = (this.#state + 0x6d2b79f5) >>> 0;
    let t = this.#state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return (t ^ (t >>> 14)) >>> 0;
  }

  nextF64(): number {
    return this.nextU32() / 2 ** 32;
  }

  fillBytes(dst: Uint8Array): void {
    let i = 0;
    while (i + 4 <= dst.length) {
      const w = this.nextU32();
      dst[i] = w & 0xff;
      dst[i + 1] = (w >>> 8) & 0xff;
      dst[i + 2] = (w >>> 16) & 0xff;
      dst[i + 3] = (w >>> 24) & 0xff;
      i += 4;
    }
    if (i < dst.length) {
      let w = this.nextU32();
      while (i < dst.length) {
        dst[i] = w & 0xff;
        w >>>= 8;
        i += 1;
      }
    }
  }
}

export interface LogEntry {
  readonly level: "info" | "warn" | "error";
  readonly message: string;
}

export class MemoryLog implements Log {
  readonly __triadCapability = true as const;
  readonly #entries: LogEntry[] = [];

  info(msg: string): void {
    this.#entries.push({ level: "info", message: msg });
  }

  warn(msg: string): void {
    this.#entries.push({ level: "warn", message: msg });
  }

  error(msg: string): void {
    this.#entries.push({ level: "error", message: msg });
  }

  entries(): LogEntry[] {
    return this.#entries.map((entry) => ({ ...entry }));
  }

  clear(): void {
    this.#entries.length = 0;
  }
}

export interface FakeStdCaps {
  readonly fs: FakeFs;
  readonly proc: FakeProc;
  readonly clock: FakeClock;
  readonly random: SeededRandom;
  readonly log: MemoryLog;
}

export interface FakeStdOptions {
  readonly fs?: FakeFsOptions;
  readonly proc?: FakeProcOptions;
  readonly startMs?: number;
  readonly seed?: number;
}

export function createFakeStd(opts?: FakeStdOptions): FakeStdCaps {
  const clock = new FakeClock(opts?.startMs);
  const fs = new FakeFs(opts?.fs ? { clock, ...opts.fs } : { clock });
  const proc = new FakeProc(opts?.proc);
  const random = new SeededRandom(opts?.seed);
  const log = new MemoryLog();
  return { fs, proc, clock, random, log };
}
