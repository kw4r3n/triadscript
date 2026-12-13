import { Result, isTrap, trap } from "@kw4r3n/triad-core";
import type {
  Clock,
  Compress,
  CompressOptions,
  DecompressOptions,
  DirEntry,
  FileStat,
  Fs,
  Hash,
  HashAlgorithm,
  HttpBody,
  HttpClient,
  HttpHandler,
  HttpHeaders,
  HttpMethod,
  HttpRequest,
  HttpResponse,
  HttpResponseInit,
  HttpServer,
  IncomingHttpRequest,
  IoError,
  Log,
  Net,
  Proc,
  ProcOptions,
  ProcOutput,
  Random,
  ServeOptions,
  WalkColumns,
  WalkEntry,
  WalkOptions,
} from "./types.ts";
import {
  bytesToHex,
  deflateStored,
  digestPureBytes,
  gunzipStored,
  gzipStored,
  inflateStored,
} from "./codec.ts";
import { normalizeHttpHeaders, normalizeHttpRequest } from "./shared.ts";
import { Url } from "./url.ts";
import { decodeUtf8, encodeUtf8 } from "./utf8.ts";
import { compileIgnoreMatcher, packWalkEntriesToColumns, validateWalkOptions } from "./walk.ts";

export interface FakeFsMeta {
  readonly mode?: number;
  readonly uid?: number;
  readonly gid?: number;
}

interface FakeFileNode {
  readonly kind: "file";
  data: Uint8Array;
  mtimeMs: number;
  mode?: number;
  uid?: number;
  gid?: number;
}

interface FakeDirNode {
  readonly kind: "dir";
  readonly children: Map<string, FakeNode>;
  mtimeMs: number;
  mode?: number;
  uid?: number;
  gid?: number;
}

interface FakeSymlinkNode {
  readonly kind: "symlink";
  target: string;
  mtimeMs: number;
  mode?: number;
  uid?: number;
  gid?: number;
}

type FakeNode = FakeFileNode | FakeDirNode | FakeSymlinkNode;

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
  readonly symlinks?: Readonly<Record<string, string>>;
  readonly metadata?: Readonly<Record<string, FakeFsMeta>>;
  readonly unreadable?: readonly string[];
  readonly clock?: Clock;
}

function statOfFakeNode(node: FakeNode): FileStat {
  const size =
    node.kind === "file"
      ? BigInt(node.data.byteLength)
      : node.kind === "symlink"
        ? BigInt(encodeUtf8(node.target).byteLength)
        : 0n;
  return {
    kind: node.kind,
    size,
    mtimeMs: node.mtimeMs,
    ...(node.mode !== undefined ? { mode: node.mode } : {}),
    ...(node.uid !== undefined ? { uid: node.uid } : {}),
    ...(node.gid !== undefined ? { gid: node.gid } : {}),
  };
}

/** `[managed]` In-memory deterministic `Fs` test double for `test(...)`. */
export class FakeFs implements Fs {
  readonly __triadCapability = true as const;
  readonly #root: FakeDirNode;
  readonly #clock: Clock | undefined;
  readonly #unreadable = new Set<string>();
  #seq = 0;

  constructor(opts?: FakeFsOptions) {
    this.#clock = opts?.clock;
    this.#root = { kind: "dir", children: new Map(), mtimeMs: this.#nextMtime() };
    const ensureParents = (path: string): void => {
      const segs = parsePathSegments(path);
      if (segs && segs.length > 1) {
        this.mkdir(`/${segs.slice(0, -1).join("/")}`, { recursive: true });
      }
    };
    if (opts?.files) {
      for (const [path, content] of Object.entries(opts.files)) {
        ensureParents(path);
        if (typeof content === "string") {
          this.writeText(path, content);
        } else {
          this.writeBytes(path, content);
        }
      }
    }
    if (opts?.symlinks) {
      for (const [path, target] of Object.entries(opts.symlinks)) {
        ensureParents(path);
        this.symlink(path, target);
      }
    }
    if (opts?.metadata) {
      for (const [path, meta] of Object.entries(opts.metadata)) {
        this.setMetadata(path, meta);
      }
    }
    if (opts?.unreadable) {
      for (const rawPath of opts.unreadable) {
        const segs = parsePathSegments(rawPath);
        if (segs) {
          this.#unreadable.add(segs.length === 0 ? "/" : `/${segs.join("/")}`);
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
      if (existing.kind === "file") {
        existing.data = copy;
        existing.mtimeMs = now;
      } else {
        parentRes.parent.children.set(parentRes.name, { kind: "file", data: copy, mtimeMs: now });
      }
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

  readBytes(path: string): Result<Uint8Array<ArrayBuffer>, IoError> {
    const segs = parsePathSegments(path);
    if (!segs) {
      return Result.err({ code: "ENOENT", message: "ENOENT: no such file or directory, ''" });
    }
    const res = this.#resolveNode(path, segs);
    if (!res.ok) return Result.err(res.error);
    if (res.node.kind === "dir") {
      return Result.err({
        code: "EISDIR",
        message: `EISDIR: illegal operation on a directory, '${path}'`,
      });
    }
    if (res.node.kind !== "file") {
      return Result.err({
        code: "EINVAL",
        message: `EINVAL: cannot read non-regular entry directly in FakeFs, '${path}'`,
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
    return Result.ok(statOfFakeNode(res.node));
  }

  symlink(path: string, target: string): Result<void, IoError> {
    const segs = parsePathSegments(path);
    if (!segs) {
      return Result.err({ code: "ENOENT", message: "ENOENT: no such file or directory, ''" });
    }
    if (segs.length === 0) {
      return Result.err({ code: "EEXIST", message: `EEXIST: file already exists, symlink '${path}'` });
    }
    const parentRes = this.#resolveParent(path, segs);
    if (!parentRes.ok) return Result.err(parentRes.error);
    if (parentRes.parent.children.has(parentRes.name)) {
      return Result.err({ code: "EEXIST", message: `EEXIST: file already exists, symlink '${path}'` });
    }
    const now = this.#nextMtime();
    parentRes.parent.children.set(parentRes.name, { kind: "symlink", target, mtimeMs: now });
    parentRes.parent.mtimeMs = now;
    return Result.ok(undefined);
  }

  setMetadata(path: string, meta: FakeFsMeta): Result<void, IoError> {
    const segs = parsePathSegments(path);
    if (!segs) {
      return Result.err({ code: "ENOENT", message: "ENOENT: no such file or directory, ''" });
    }
    const res = this.#resolveNode(path, segs);
    if (!res.ok) return Result.err(res.error);
    if (meta.mode !== undefined) res.node.mode = meta.mode & 0o7777;
    if (meta.uid !== undefined) res.node.uid = meta.uid;
    if (meta.gid !== undefined) res.node.gid = meta.gid;
    return Result.ok(undefined);
  }

  readLink(path: string): Result<string, IoError> {
    const segs = parsePathSegments(path);
    if (!segs) {
      return Result.err({ code: "ENOENT", message: "ENOENT: no such file or directory, ''" });
    }
    const res = this.#resolveNode(path, segs);
    if (!res.ok) return Result.err(res.error);
    if (res.node.kind !== "symlink") {
      return Result.err({ code: "EINVAL", message: `EINVAL: invalid argument, readlink '${path}'` });
    }
    return Result.ok(res.node.target);
  }

  walk(root: string, opts?: WalkOptions): Result<WalkEntry[], IoError> {
    const optErr = validateWalkOptions(opts);
    if (optErr) return Result.err(optErr);
    const segs = parsePathSegments(root);
    if (!segs) {
      return Result.err({ code: "ENOENT", message: "ENOENT: no such file or directory, ''" });
    }
    const res = this.#resolveNode(root, segs);
    if (!res.ok) return Result.err(res.error);
    if (res.node.kind !== "dir") {
      return Result.err({ code: "ENOTDIR", message: `ENOTDIR: not a directory, scandir '${root}'` });
    }

    const rootPath = segs.length === 0 ? "/" : `/${segs.join("/")}`;
    if (this.#unreadable.has(rootPath)) {
      return Result.err({ code: "EACCES", message: `EACCES: permission denied, scandir '${rootPath}'` });
    }

    const ignoreFn = compileIgnoreMatcher(opts?.ignore);
    const includeStat = opts?.includeStat === true;
    const readLinks = opts?.readLinks === true;
    const maxDepth = opts?.maxDepth;
    const skipErrors = opts?.skipErrors !== false;
    const onError = opts?.onError;
    const out: WalkEntry[] = [];
    const stack: { readonly dir: FakeDirNode; readonly dirPath: string; readonly depth: number }[] = [
      { dir: res.node, dirPath: rootPath, depth: 0 },
    ];

    while (stack.length > 0) {
      const cur = stack.pop()!;
      if (this.#unreadable.has(cur.dirPath)) {
        const err: IoError = {
          code: "EACCES",
          message: `EACCES: permission denied, scandir '${cur.dirPath}'`,
        };
        if (skipErrors) {
          onError?.({ path: cur.dirPath, error: err });
          continue;
        }
        return Result.err(err);
      }
      const names = [...cur.dir.children.keys()].sort();
      const canDescend = maxDepth === undefined || cur.depth < maxDepth;
      const nextDepth = cur.depth + 1;
      for (let i = 0; i < names.length; i += 1) {
        const name = names[i]!;
        const child = cur.dir.children.get(name)!;
        const full = cur.dirPath === "/" ? `/${name}` : `${cur.dirPath}/${name}`;
        if (ignoreFn && ignoreFn(full, name)) continue;
        if (child.kind !== "dir" && this.#unreadable.has(full)) {
          const err: IoError = {
            code: "EACCES",
            message: `EACCES: permission denied, lstat '${full}'`,
          };
          if (skipErrors) {
            onError?.({ path: full, error: err });
            continue;
          }
          return Result.err(err);
        }
        const entry: WalkEntry =
          includeStat && readLinks && child.kind === "symlink"
            ? { path: full, name, kind: child.kind, stat: statOfFakeNode(child), linkTarget: child.target }
            : includeStat
              ? { path: full, name, kind: child.kind, stat: statOfFakeNode(child) }
              : readLinks && child.kind === "symlink"
                ? { path: full, name, kind: child.kind, linkTarget: child.target }
                : { path: full, name, kind: child.kind };
        out.push(entry);
        if (canDescend && child.kind === "dir") {
          stack.push({ dir: child, dirPath: full, depth: nextDepth });
        }
      }
    }

    if (opts?.sort === true) {
      out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    }
    return Result.ok(out);
  }

  async walkAsync(root: string, opts?: WalkOptions): Promise<Result<WalkEntry[], IoError>> {
    return this.walk(root, opts);
  }

  walkColumns(root: string, opts?: WalkOptions): Result<WalkColumns, IoError> {
    const res = this.walk(root, opts);
    return res.kind === "ok" ? Result.ok(packWalkEntriesToColumns(res.value, opts)) : res;
  }

  async walkColumnsAsync(root: string, opts?: WalkOptions): Promise<Result<WalkColumns, IoError>> {
    return this.walkColumns(root, opts);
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
      if (srcNode.kind !== "dir" && dstNode.kind === "dir") {
        return Result.err({
          code: "EISDIR",
          message: `EISDIR: illegal operation on a directory, '${to}'`,
        });
      }
      if (srcNode.kind === "dir" && dstNode.kind !== "dir") {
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

/** `[managed]` Scriptable deterministic `Proc` test double that records calls. */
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

/** `[managed]` Manually advanced deterministic `Clock` test double. */
export class FakeClock implements Clock {
  readonly __triadCapability = true as const;
  #nowMs: number;
  #monoMs: number;

  constructor(startMs = 0, startMonoMs = 0) {
    this.#nowMs = Number.isFinite(startMs) ? startMs : 0;
    this.#monoMs = Number.isFinite(startMonoMs) ? startMonoMs : 0;
  }

  nowMs(): number {
    return this.#nowMs;
  }

  monotonicMs(): number {
    return this.#monoMs;
  }

  advance(ms: number): void {
    if (Number.isFinite(ms) && ms > 0) {
      this.#nowMs += ms;
      this.#monoMs += ms;
    }
  }

  async sleep(ms: number): Promise<void> {
    if (Number.isFinite(ms) && ms > 0) {
      this.#nowMs += ms;
      this.#monoMs += ms;
    }
  }
}

/** `[managed]` Seeded deterministic `Random` test double. */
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

/** `[managed]` In-memory `Log` test double that records entries. */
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

export interface FakeHttpCall {
  readonly method: HttpMethod;
  readonly url: string;
  readonly headers: HttpHeaders;
  readonly body: Uint8Array<ArrayBuffer>;
}

export type FakeFetchHandler = HttpHandler;

export interface FakeNetOptions {
  readonly onFetch?: FakeFetchHandler;
  readonly routes?: Readonly<Record<string, HttpResponseInit | FakeFetchHandler>>;
}

interface FakeServerRecord {
  readonly host: string;
  readonly port: number;
  readonly url: string;
  readonly handler: HttpHandler;
}

function bodyToBytes(body: HttpBody | undefined): Uint8Array<ArrayBuffer> {
  if (body === undefined) return new Uint8Array(0);
  return typeof body === "string" ? encodeUtf8(body) : new Uint8Array(body);
}

function normalizeHttpResponseInit(init: HttpResponseInit): HttpResponse {
  const bytes = bodyToBytes(init.body);
  return {
    status: init.status ?? 200,
    headers: normalizeHttpHeaders(init.headers),
    body: bytes,
    text(): string {
      return decodeUtf8(bytes);
    },
  };
}

function splitRelativeTarget(rawUrl: string): {
  readonly url: string;
  readonly path: string;
  readonly query: string;
} {
  const hashIdx = rawUrl.indexOf("#");
  const withoutHash = hashIdx >= 0 ? rawUrl.slice(0, hashIdx) : rawUrl;
  const qIdx = withoutHash.indexOf("?");
  const rawPath = qIdx >= 0 ? withoutHash.slice(0, qIdx) : withoutHash;
  const path = rawPath.startsWith("/") ? rawPath : `/${rawPath}`;
  const query = qIdx >= 0 ? withoutHash.slice(qIdx + 1) : "";
  const url = query.length > 0 ? `${path}?${query}` : path;
  return { url, path, query };
}

function normalizeFakeHost(host: string): string {
  const stripped = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  return stripped.toLowerCase();
}

/** `[managed]` Deterministic `Net`/`HttpClient` test double with scripted handlers (no real sockets). */
export class FakeNet implements Net, HttpClient {
  readonly __triadCapability = true as const;
  readonly __triadHttpClient = true as const;
  readonly __triadNet = true as const;
  readonly requests: FakeHttpCall[] = [];
  readonly #routes = new Map<string, HttpResponseInit | FakeFetchHandler>();
  readonly #servers = new Map<string, FakeServerRecord>();
  #onFetch: FakeFetchHandler | undefined;
  #nextPort = 10000;

  constructor(opts?: FakeNetOptions) {
    this.#onFetch = opts?.onFetch;
    if (opts?.routes) {
      for (const [pattern, target] of Object.entries(opts.routes)) {
        this.#routes.set(pattern, target);
      }
    }
  }

  setHandler(handler: FakeFetchHandler | undefined): void {
    this.#onFetch = handler;
  }

  route(pattern: string, target: HttpResponseInit | FakeFetchHandler): void {
    this.#routes.set(pattern, target);
  }

  clearRoutes(): void {
    this.#routes.clear();
  }

  clearRequests(): void {
    this.requests.length = 0;
  }

  activeServers(): readonly { readonly host: string; readonly port: number; readonly url: string }[] {
    const out: { readonly host: string; readonly port: number; readonly url: string }[] = [];
    for (const s of this.#servers.values()) {
      out.push({ host: s.host, port: s.port, url: s.url });
    }
    return out;
  }

  #isPortInUse(host: string, port: number): boolean {
    const normHost = normalizeFakeHost(host);
    for (const s of this.#servers.values()) {
      if (s.port !== port) continue;
      if (
        s.host === normHost ||
        s.host === "0.0.0.0" ||
        s.host === "::" ||
        normHost === "0.0.0.0" ||
        normHost === "::"
      ) {
        return true;
      }
    }
    return false;
  }

  #findServer(host: string, port: number): FakeServerRecord | undefined {
    const normHost = normalizeFakeHost(host);
    const exact = this.#servers.get(`${normHost}:${port}`);
    if (exact) return exact;
    for (const s of this.#servers.values()) {
      if (s.port !== port) continue;
      if (s.host === "0.0.0.0" || s.host === "::") return s;
    }
    return undefined;
  }

  #findRoute(
    method: string,
    fullUrl: string,
    requestTarget: string,
    path: string,
  ): HttpResponseInit | FakeFetchHandler | undefined {
    const candidates = [
      `${method} ${fullUrl}`,
      `${method} ${requestTarget}`,
      `${method} ${path}`,
      fullUrl,
      requestTarget,
      path,
    ];
    for (let i = 0; i < candidates.length; i += 1) {
      const hit = this.#routes.get(candidates[i]!);
      if (hit !== undefined) return hit;
    }
    return undefined;
  }

  async serve(opts: ServeOptions, handler: HttpHandler): Promise<Result<HttpServer, IoError>> {
    const rawHost = opts.host ?? "127.0.0.1";
    const host = normalizeFakeHost(rawHost);
    if (host.length === 0) {
      return Result.err({ code: "EINVAL", message: "Net.serve: empty host" });
    }
    const reqPort = opts.port ?? 0;
    if (!Number.isInteger(reqPort) || reqPort < 0 || reqPort > 65535) {
      return Result.err({ code: "EINVAL", message: `Net.serve: invalid port ${reqPort}` });
    }

    let boundPort = reqPort;
    if (boundPort === 0) {
      while (this.#nextPort <= 65535 && this.#isPortInUse(host, this.#nextPort)) {
        this.#nextPort += 1;
      }
      if (this.#nextPort > 65535) {
        return Result.err({ code: "EADDRINUSE", message: "Net.serve: no ephemeral port available" });
      }
      boundPort = this.#nextPort;
      this.#nextPort += 1;
    } else if (this.#isPortInUse(host, boundPort)) {
      return Result.err({
        code: "EADDRINUSE",
        message: `EADDRINUSE: address already in use ${rawHost}:${boundPort}`,
      });
    }

    const urlHost = rawHost.includes(":") && !rawHost.startsWith("[") ? `[${rawHost}]` : rawHost;
    const serverUrl = `http://${urlHost}:${boundPort}`;
    const key = `${host}:${boundPort}`;
    const record: FakeServerRecord = { host, port: boundPort, url: serverUrl, handler };
    this.#servers.set(key, record);

    let closed = false;
    const close = async (): Promise<void> => {
      if (closed) return;
      closed = true;
      if (this.#servers.get(key) === record) {
        this.#servers.delete(key);
      }
    };

    return Result.ok({
      host: rawHost,
      port: boundPort,
      url: serverUrl,
      close,
      async [Symbol.asyncDispose](): Promise<void> {
        await close();
      },
    });
  }

  async dispatch(req: string | HttpRequest): Promise<Result<HttpResponse, IoError>> {
    const norm = normalizeHttpRequest(req);
    if (norm.kind === "err") return norm;
    const { req: r, method } = norm.value;

    const reqHeaders = normalizeHttpHeaders(r.headers);
    const reqBody = bodyToBytes(r.body);
    this.requests.push({
      method,
      url: r.url,
      headers: reqHeaders,
      body: new Uint8Array(reqBody),
    });

    let targetPath: string;
    let targetQuery: string;
    let requestTarget: string;
    let matchedServer: FakeServerRecord | undefined;

    if (r.url.includes("://")) {
      const parsed = Url.parse(r.url);
      if (parsed.kind === "err") {
        return Result.err({ code: "EINVAL", message: parsed.error.message });
      }
      const p = parsed.value;
      const effectivePort = p.port ?? (p.scheme === "https" ? 443 : 80);
      targetPath = p.path;
      targetQuery = p.query ?? "";
      requestTarget = targetQuery.length > 0 ? `${targetPath}?${targetQuery}` : targetPath;
      matchedServer = this.#findServer(p.host, effectivePort);
    } else {
      const rel = splitRelativeTarget(r.url);
      targetPath = rel.path;
      targetQuery = rel.query;
      requestTarget = rel.url;
    }

    const incoming: IncomingHttpRequest = {
      method,
      url: requestTarget,
      path: targetPath,
      query: targetQuery,
      headers: reqHeaders,
      body: new Uint8Array(reqBody),
      text(): string {
        return decodeUtf8(reqBody);
      },
    };

    try {
      if (matchedServer !== undefined) {
        let init: HttpResponseInit;
        try {
          init = await matchedServer.handler(incoming);
        } catch (handlerErr) {
          if (isTrap(handlerErr)) throw handlerErr;
          init = {
            status: 500,
            headers: { "content-type": "text/plain; charset=utf-8" },
            body: "Internal Server Error",
          };
        }
        return Result.ok(normalizeHttpResponseInit(init));
      }

      const routeTarget = this.#findRoute(method, r.url, requestTarget, targetPath);
      if (routeTarget !== undefined) {
        const init = typeof routeTarget === "function" ? await routeTarget(incoming) : routeTarget;
        return Result.ok(normalizeHttpResponseInit(init));
      }

      if (this.#onFetch !== undefined) {
        const init = await this.#onFetch(incoming);
        return Result.ok(normalizeHttpResponseInit(init));
      }

      return Result.err({
        code: "ECONNREFUSED",
        message: `FakeNet: connection refused for '${r.url}'`,
      });
    } catch (e) {
      if (isTrap(e)) throw e;
      return Result.err({
        code: "ECONNRESET",
        message: e instanceof Error ? e.message : String(e),
      });
    }
  }

  fetch(req: string | HttpRequest): Promise<Result<HttpResponse, IoError>> {
    return this.dispatch(req);
  }
}

function assertFakeHashAlgo(algo: HashAlgorithm, label: string): void {
  if (algo !== "sha256" && algo !== "md5") {
    trap("T003", `${label}: unsupported hash algorithm '${String(algo)}'`);
  }
}

/** `[managed]` Deterministic SHA-256 / MD5 test double implementing `Hash` (wired to optional `Fs` for `digestFile*`). */
export class FakeHash implements Hash {
  readonly __triadCapability = true as const;
  readonly #fs: Fs | undefined;

  constructor(fs?: Fs) {
    this.#fs = fs;
  }

  digest(algo: HashAlgorithm, data: Uint8Array | string): string {
    assertFakeHashAlgo(algo, "FakeHash.digest");
    return bytesToHex(digestPureBytes(algo, data));
  }

  digestBytes(algo: HashAlgorithm, data: Uint8Array | string): Uint8Array<ArrayBuffer> {
    assertFakeHashAlgo(algo, "FakeHash.digestBytes");
    return digestPureBytes(algo, data);
  }

  digestFile(algo: HashAlgorithm, path: string): Result<string, IoError> {
    assertFakeHashAlgo(algo, "FakeHash.digestFile");
    if (!this.#fs) {
      return Result.err({
        code: "ENOSYS",
        message: "FakeHash.digestFile requires an Fs instance passed to new FakeHash(fs)",
      });
    }
    const bytes = this.#fs.readBytes(path);
    if (bytes.kind === "err") return bytes;
    return Result.ok(bytesToHex(digestPureBytes(algo, bytes.value)));
  }

  digestFileAsync(algo: HashAlgorithm, path: string): Promise<Result<string, IoError>> {
    return Promise.resolve(this.digestFile(algo, path));
  }
}

export interface FakeCompressOptions {
  readonly onGzip?: (data: Uint8Array, opts?: CompressOptions) => Result<Uint8Array<ArrayBuffer>, IoError>;
  readonly onGunzip?: (data: Uint8Array, opts?: DecompressOptions) => Result<Uint8Array<ArrayBuffer>, IoError>;
}

/** `[managed]` Deterministic RFC 1951/1952 stored-block test double implementing `Compress` (compatible with Node `zlib`). */
export class FakeCompress implements Compress {
  readonly __triadCapability = true as const;
  readonly #opts: FakeCompressOptions | undefined;

  constructor(opts?: FakeCompressOptions) {
    this.#opts = opts;
  }

  gzip(data: Uint8Array | string, opts?: CompressOptions): Result<Uint8Array<ArrayBuffer>, IoError> {
    if (this.#opts?.onGzip) {
      const bytes = typeof data === "string" ? encodeUtf8(data) : data;
      return this.#opts.onGzip(bytes, opts);
    }
    return gzipStored(data, opts);
  }

  gunzip(data: Uint8Array, opts?: DecompressOptions): Result<Uint8Array<ArrayBuffer>, IoError> {
    if (this.#opts?.onGunzip) return this.#opts.onGunzip(data, opts);
    return gunzipStored(data, opts);
  }

  gzipAsync(
    data: Uint8Array | string,
    opts?: CompressOptions,
  ): Promise<Result<Uint8Array<ArrayBuffer>, IoError>> {
    return Promise.resolve(this.gzip(data, opts));
  }

  gunzipAsync(
    data: Uint8Array,
    opts?: DecompressOptions,
  ): Promise<Result<Uint8Array<ArrayBuffer>, IoError>> {
    return Promise.resolve(this.gunzip(data, opts));
  }

  deflate(
    data: Uint8Array | string,
    opts?: CompressOptions,
  ): Result<Uint8Array<ArrayBuffer>, IoError> {
    return deflateStored(data, opts);
  }

  inflate(data: Uint8Array, opts?: DecompressOptions): Result<Uint8Array<ArrayBuffer>, IoError> {
    return inflateStored(data, opts);
  }

  deflateAsync(
    data: Uint8Array | string,
    opts?: CompressOptions,
  ): Promise<Result<Uint8Array<ArrayBuffer>, IoError>> {
    return Promise.resolve(this.deflate(data, opts));
  }

  inflateAsync(
    data: Uint8Array,
    opts?: DecompressOptions,
  ): Promise<Result<Uint8Array<ArrayBuffer>, IoError>> {
    return Promise.resolve(this.inflate(data, opts));
  }
}

export interface FakeStdCaps {
  readonly fs: FakeFs;
  readonly proc: FakeProc;
  readonly clock: FakeClock;
  readonly random: SeededRandom;
  readonly log: MemoryLog;
  readonly http: HttpClient;
  readonly net: FakeNet;
  readonly hash: FakeHash;
  readonly compress: FakeCompress;
}

export interface FakeStdOptions {
  readonly fs?: FakeFsOptions;
  readonly proc?: FakeProcOptions;
  readonly net?: FakeNetOptions;
  readonly compress?: FakeCompressOptions;
  readonly startMs?: number;
  readonly seed?: number;
}

/** `[managed]` Builds a full set of fake std capabilities (`fs`, `proc`, `clock`, `random`, `log`, `http`, `net`, `hash`, `compress`) for tests. */
export function createFakeStd(opts?: FakeStdOptions): FakeStdCaps {
  const clock = new FakeClock(opts?.startMs);
  const fs = new FakeFs(opts?.fs ? { clock, ...opts.fs } : { clock });
  const proc = new FakeProc(opts?.proc);
  const random = new SeededRandom(opts?.seed);
  const log = new MemoryLog();
  const net = new FakeNet(opts?.net);
  const hash = new FakeHash(fs);
  const compress = new FakeCompress(opts?.compress);
  return { fs, proc, clock, random, log, http: net, net, hash, compress };
}
