import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes, randomFillSync } from "node:crypto";
import {
  closeSync,
  createReadStream,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
  type BigIntStats,
  type Dirent,
  type Stats,
} from "node:fs";
import {
  lstat as lstatAsync,
  readdir as readdirAsync,
  readlink as readlinkAsync,
  stat as statAsync,
} from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { basename, dirname, join } from "node:path";
import {
  deflate,
  deflateSync,
  gunzip,
  gunzipSync,
  gzip,
  gzipSync,
  inflate,
  inflateSync,
  type ZlibOptions,
} from "node:zlib";
import { Result, isTrap, trap, type Js } from "@kw4r3n/triad-core";
import type {
  Clock,
  Compress,
  CompressOptions,
  DecompressOptions,
  DirEntry,
  FileStat,
  Fs,
  FsEntryKind,
  Hash,
  HashAlgorithm,
  HttpClient,
  HttpHandler,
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
  WalkEntry,
  WalkOptions,
} from "./types.ts";
import {
  MAX_TIMEOUT_MS,
  assertValidJsHost,
  createFetchHttpClient,
  errorToIoError,
  extractJs,
  setSafeRecordProp,
  type JsInput,
} from "./shared.ts";
import {
  toBytesInput,
  validateCompressOptions,
  validateDecompressOptions,
} from "./codec.ts";
import { compileIgnoreMatcher, packWalkEntriesToColumns, validateWalkOptions } from "./walk.ts";
import {
  runNativeWalk,
  runNativeWalkAsync,
  runNativeWalkColumns,
  runNativeWalkColumnsAsync,
} from "./walk-native.ts";

export interface NodeStdCaps {
  readonly fs: Fs;
  readonly proc: Proc;
  readonly clock: Clock;
  readonly random: Random;
  readonly log: Log;
  readonly http: HttpClient;
  readonly net: Net;
  readonly hash: Hash;
  readonly compress: Compress;
}

const MAX_PROC_OUTPUT_BYTES = 16 * 1024 * 1024;
const MAX_HTTP_BODY_BYTES = 64 * 1024 * 1024;
let atomicTempSeq = 0;

const toIoError = errorToIoError;

function entryKindOf(stat: {
  isSymbolicLink(): boolean;
  isDirectory(): boolean;
  isFile(): boolean;
}): FsEntryKind {
  return stat.isSymbolicLink()
    ? "symlink"
    : stat.isDirectory()
      ? "dir"
      : stat.isFile()
        ? "file"
        : "other";
}

function writeAtomic(path: string, data: string | Uint8Array): Result<void, IoError> {
  if (path.length === 0) {
    return Result.err({ code: "ENOENT", message: "ENOENT: no such file or directory, open ''" });
  }
  const dir = dirname(path);
  const base = basename(path);
  const suffix = `${process.pid}-${++atomicTempSeq}-${randomBytes(4).toString("hex")}`;
  const tmpPath = join(dir, `.${base}.triadtmp-${suffix}`);
  let fd: number | undefined;
  try {
    fd = openSync(tmpPath, "wx", 0o666);
    if (typeof data === "string") {
      writeFileSync(fd, data, "utf8");
    } else {
      writeFileSync(fd, data);
    }
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(tmpPath, path);
    return Result.ok(undefined);
  } catch (e) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore close failure during error cleanup
      }
    }
    try {
      unlinkSync(tmpPath);
    } catch {
      // ignore temp cleanup failure when temp file was never created
    }
    return Result.err(toIoError(e));
  }
}

function normalizeWalkRoot(root: string): string {
  if (root.length <= 1) return root;
  let end = root.length;
  if (process.platform === "win32") {
    while (end > 1 && (root[end - 1] === "/" || root[end - 1] === "\\")) {
      if (end === 3 && root[1] === ":" && /[A-Za-z]/.test(root[0]!)) break;
      end -= 1;
    }
  } else {
    while (end > 1 && root[end - 1] === "/") end -= 1;
  }
  return end === root.length ? root : root.slice(0, end);
}

function joinWalkPath(dir: string, name: string): string {
  const last = dir.charCodeAt(dir.length - 1);
  return last === 47 || (process.platform === "win32" && last === 92) ? `${dir}${name}` : `${dir}/${name}`;
}

function isUnknownDirent(d: Dirent): boolean {
  return (
    !d.isFile() &&
    !d.isDirectory() &&
    !d.isSymbolicLink() &&
    !d.isFIFO() &&
    !d.isSocket() &&
    !d.isBlockDevice() &&
    !d.isCharacterDevice()
  );
}

function fileStatFromBigInt(st: BigIntStats): FileStat {
  return {
    kind: entryKindOf(st),
    size: st.size,
    mtimeMs: Number(st.mtimeNs) / 1e6,
    mode: Number(st.mode) & 0o7777,
    uid: Number(st.uid),
    gid: Number(st.gid),
  };
}

function fileStatFromNumbers(st: Stats): FileStat {
  return {
    kind: entryKindOf(st),
    size: BigInt(st.size),
    mtimeMs: st.mtimeMs,
    mode: st.mode & 0o7777,
    uid: st.uid,
    gid: st.gid,
  };
}

function validateWalkRootStat(
  root: string,
  rootStat: Stats,
): { readonly baseDir: string } | { readonly err: IoError } {
  if (!rootStat.isDirectory()) {
    return {
      err: {
        code: "ENOTDIR",
        message: `ENOTDIR: not a directory, scandir '${root}'`,
      },
    };
  }
  return { baseDir: normalizeWalkRoot(root) };
}

function prepareWalk(
  root: string,
  opts: WalkOptions | undefined,
): { readonly baseDir: string } | { readonly err: IoError } {
  const optErr = validateWalkOptions(opts);
  if (optErr) return { err: optErr };
  if (root.includes("\0")) {
    return { err: { code: "EINVAL", message: "EINVAL: invalid argument, root path contains NUL byte" } };
  }
  if (root.length === 0) {
    return { err: { code: "ENOENT", message: "ENOENT: no such file or directory, ''" } };
  }
  try {
    return validateWalkRootStat(root, statSync(root));
  } catch (e) {
    return { err: toIoError(e) };
  }
}

async function prepareWalkAsync(
  root: string,
  opts: WalkOptions | undefined,
): Promise<{ readonly baseDir: string } | { readonly err: IoError }> {
  const optErr = validateWalkOptions(opts);
  if (optErr) return { err: optErr };
  if (root.includes("\0")) {
    return { err: { code: "EINVAL", message: "EINVAL: invalid argument, root path contains NUL byte" } };
  }
  if (root.length === 0) {
    return { err: { code: "ENOENT", message: "ENOENT: no such file or directory, ''" } };
  }
  try {
    return validateWalkRootStat(root, await statAsync(root));
  } catch (e) {
    return { err: toIoError(e) };
  }
}

function buildWalkEntry(
  path: string,
  name: string,
  kind: FsEntryKind,
  stat: FileStat | undefined,
  linkTarget: string | undefined,
): WalkEntry {
  return stat !== undefined && linkTarget !== undefined
    ? { path, name, kind, stat, linkTarget }
    : stat !== undefined
      ? { path, name, kind, stat }
      : linkTarget !== undefined
        ? { path, name, kind, linkTarget }
        : { path, name, kind };
}

function walkJs(baseDir: string, opts: WalkOptions | undefined): Result<WalkEntry[], IoError> {
  const ignoreFn = compileIgnoreMatcher(opts?.ignore);
  const includeStat = opts?.includeStat === true;
  const readLinks = opts?.readLinks === true;
  const maxDepth = opts?.maxDepth;
  const skipErrors = opts?.skipErrors !== false;
  const onError = opts?.onError;
  const out: WalkEntry[] = [];
  const stack: { readonly dir: string; readonly depth: number }[] = [
    { dir: baseDir, depth: 0 },
  ];

  while (stack.length > 0) {
    const cur = stack.pop()!;
    let dirents: Dirent[];
    try {
      dirents = readdirSync(cur.dir, { withFileTypes: true });
    } catch (e) {
      const ioErr = toIoError(e);
      if (skipErrors && cur.depth > 0) {
        onError?.({ path: cur.dir, error: ioErr });
        continue;
      }
      return Result.err(ioErr);
    }

    const canDescend = maxDepth === undefined || cur.depth < maxDepth;
    const nextDepth = cur.depth + 1;

    for (let i = 0; i < dirents.length; i += 1) {
      const d = dirents[i]!;
      const name = d.name;
      const full = joinWalkPath(cur.dir, name);
      if (ignoreFn && ignoreFn(full, name)) continue;

      let kind: FsEntryKind;
      let entryStat: FileStat | undefined;
      if (includeStat) {
        try {
          entryStat = fileStatFromNumbers(lstatSync(full));
          kind = entryStat.kind;
        } catch (e) {
          const ioErr = toIoError(e);
          if (skipErrors) {
            onError?.({ path: full, error: ioErr });
            continue;
          }
          return Result.err(ioErr);
        }
      } else {
        kind = entryKindOf(d);
        if (kind === "other" && isUnknownDirent(d)) {
          // Fallback when filesystem does not populate dirent d_type (DT_UNKNOWN)
          try {
            kind = entryKindOf(lstatSync(full));
          } catch (e) {
            const ioErr = toIoError(e);
            if (skipErrors) {
              onError?.({ path: full, error: ioErr });
              continue;
            }
            return Result.err(ioErr);
          }
        }
      }

      let linkTarget: string | undefined;
      if (readLinks && kind === "symlink") {
        try {
          linkTarget = readlinkSync(full, "utf8");
        } catch (e) {
          const ioErr = toIoError(e);
          if (!skipErrors) return Result.err(ioErr);
          onError?.({ path: full, error: ioErr });
        }
      }

      out.push(buildWalkEntry(full, name, kind, entryStat, linkTarget));

      if (canDescend && kind === "dir") {
        stack.push({ dir: full, depth: nextDepth });
      }
    }
  }

  if (opts?.sort === true) {
    out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  }
  return Result.ok(out);
}

async function walkJsAsync(
  baseDir: string,
  opts: WalkOptions | undefined,
): Promise<Result<WalkEntry[], IoError>> {
  const ignoreFn = compileIgnoreMatcher(opts?.ignore);
  const includeStat = opts?.includeStat === true;
  const readLinks = opts?.readLinks === true;
  const maxDepth = opts?.maxDepth;
  const skipErrors = opts?.skipErrors !== false;
  const onError = opts?.onError;
  const out: WalkEntry[] = [];
  const stack: { readonly dir: string; readonly depth: number }[] = [
    { dir: baseDir, depth: 0 },
  ];

  while (stack.length > 0) {
    const cur = stack.pop()!;
    let dirents: Dirent[];
    try {
      dirents = await readdirAsync(cur.dir, { withFileTypes: true });
    } catch (e) {
      const ioErr = toIoError(e);
      if (skipErrors && cur.depth > 0) {
        onError?.({ path: cur.dir, error: ioErr });
        continue;
      }
      return Result.err(ioErr);
    }

    const canDescend = maxDepth === undefined || cur.depth < maxDepth;
    const nextDepth = cur.depth + 1;

    for (let i = 0; i < dirents.length; i += 1) {
      const d = dirents[i]!;
      const name = d.name;
      const full = joinWalkPath(cur.dir, name);
      if (ignoreFn && ignoreFn(full, name)) continue;

      let kind: FsEntryKind;
      let entryStat: FileStat | undefined;
      if (includeStat) {
        try {
          entryStat = fileStatFromNumbers(await lstatAsync(full));
          kind = entryStat.kind;
        } catch (e) {
          const ioErr = toIoError(e);
          if (skipErrors) {
            onError?.({ path: full, error: ioErr });
            continue;
          }
          return Result.err(ioErr);
        }
      } else {
        kind = entryKindOf(d);
        if (kind === "other" && isUnknownDirent(d)) {
          try {
            kind = entryKindOf(await lstatAsync(full));
          } catch (e) {
            const ioErr = toIoError(e);
            if (skipErrors) {
              onError?.({ path: full, error: ioErr });
              continue;
            }
            return Result.err(ioErr);
          }
        }
      }

      let linkTarget: string | undefined;
      if (readLinks && kind === "symlink") {
        try {
          linkTarget = await readlinkAsync(full, "utf8");
        } catch (e) {
          const ioErr = toIoError(e);
          if (!skipErrors) return Result.err(ioErr);
          onError?.({ path: full, error: ioErr });
        }
      }

      out.push(buildWalkEntry(full, name, kind, entryStat, linkTarget));

      if (canDescend && kind === "dir") {
        stack.push({ dir: full, depth: nextDepth });
      }
    }
  }

  if (opts?.sort === true) {
    out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  }
  return Result.ok(out);
}

export function createNodeFs(jsOrHost: JsInput): Fs {
  extractJs(jsOrHost, "createNodeFs");
  return {
    __triadCapability: true,
    readText(path) {
      try {
        return Result.ok(readFileSync(path, "utf8"));
      } catch (e) {
        return Result.err(toIoError(e));
      }
    },
    writeText(path, text) {
      try {
        writeFileSync(path, text, "utf8");
        return Result.ok(undefined);
      } catch (e) {
        return Result.err(toIoError(e));
      }
    },
    writeTextAtomic(path, text) {
      return writeAtomic(path, text);
    },
    readBytes(path) {
      try {
        return Result.ok(toOwnedUint8Array(readFileSync(path)));
      } catch (e) {
        return Result.err(toIoError(e));
      }
    },
    writeBytes(path, data) {
      try {
        writeFileSync(path, data);
        return Result.ok(undefined);
      } catch (e) {
        return Result.err(toIoError(e));
      }
    },
    writeBytesAtomic(path, data) {
      return writeAtomic(path, data);
    },
    exists(path) {
      return path.length > 0 && existsSync(path);
    },
    stat(path) {
      try {
        return Result.ok(fileStatFromBigInt(lstatSync(path, { bigint: true })));
      } catch (e) {
        return Result.err(toIoError(e));
      }
    },
    readDir(path) {
      try {
        const entries = readdirSync(path, { withFileTypes: true }).map((dirent): DirEntry => {
          let kind = entryKindOf(dirent);
          if (kind === "other" && isUnknownDirent(dirent)) {
            try {
              kind = entryKindOf(lstatSync(join(path, dirent.name)));
            } catch {
              // keep "other" if entry disappeared between readdir and lstat
            }
          }
          return { name: dirent.name, kind };
        });
        entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
        return Result.ok(entries);
      } catch (e) {
        return Result.err(toIoError(e));
      }
    },
    readLink(path) {
      try {
        return Result.ok(readlinkSync(path, "utf8"));
      } catch (e) {
        return Result.err(toIoError(e));
      }
    },
    walk(root, opts) {
      const prep = prepareWalk(root, opts);
      if ("err" in prep) return Result.err(prep.err);
      const nativeRes = runNativeWalk(prep.baseDir, opts);
      if (nativeRes !== undefined) return nativeRes;
      return walkJs(prep.baseDir, opts);
    },
    async walkAsync(root, opts) {
      const prep = await prepareWalkAsync(root, opts);
      if ("err" in prep) return Result.err(prep.err);
      const nativePromise = runNativeWalkAsync(prep.baseDir, opts);
      if (nativePromise !== undefined) return await nativePromise;
      return await walkJsAsync(prep.baseDir, opts);
    },
    walkColumns(root, opts) {
      const prep = prepareWalk(root, opts);
      if ("err" in prep) return Result.err(prep.err);
      const nativeRes = runNativeWalkColumns(prep.baseDir, opts);
      if (nativeRes !== undefined) return nativeRes;
      const jsRes = walkJs(prep.baseDir, opts);
      return jsRes.kind === "ok"
        ? Result.ok(packWalkEntriesToColumns(jsRes.value, opts))
        : jsRes;
    },
    async walkColumnsAsync(root, opts) {
      const prep = await prepareWalkAsync(root, opts);
      if ("err" in prep) return Result.err(prep.err);
      const nativePromise = runNativeWalkColumnsAsync(prep.baseDir, opts);
      if (nativePromise !== undefined) return await nativePromise;
      const jsRes = await walkJsAsync(prep.baseDir, opts);
      return jsRes.kind === "ok"
        ? Result.ok(packWalkEntriesToColumns(jsRes.value, opts))
        : jsRes;
    },
    mkdir(path, opts) {
      try {
        mkdirSync(path, { recursive: opts?.recursive === true });
        return Result.ok(undefined);
      } catch (e) {
        return Result.err(toIoError(e));
      }
    },
    remove(path, opts) {
      try {
        rmSync(path, { recursive: opts?.recursive === true, force: false });
        return Result.ok(undefined);
      } catch (e) {
        return Result.err(toIoError(e));
      }
    },
    rename(from, to) {
      try {
        renameSync(from, to);
        return Result.ok(undefined);
      } catch (e) {
        return Result.err(toIoError(e));
      }
    },
  };
}

export function createNodeProc(jsOrHost: JsInput, args?: readonly string[]): Proc {
  extractJs(jsOrHost, "createNodeProc");
  const fixedArgs = args ? [...args] : undefined;
  return {
    __triadCapability: true,
    run(
      program: string,
      procArgs: readonly string[],
      opts?: ProcOptions,
    ): Promise<Result<ProcOutput, IoError>> {
      if (program.length === 0) {
        return Promise.resolve(Result.err({ code: "EINVAL", message: "Proc.run: empty program" }));
      }
      if (
        opts?.timeoutMs !== undefined &&
        (!Number.isFinite(opts.timeoutMs) || opts.timeoutMs < 0)
      ) {
        return Promise.resolve(
          Result.err({
            code: "EINVAL",
            message: `Proc.run: invalid timeoutMs ${opts.timeoutMs}`,
          }),
        );
      }

      let mergedEnv: Record<string, string | undefined> | undefined;
      if (opts?.env !== undefined) {
        mergedEnv = { ...process.env };
        for (const [k, v] of Object.entries(opts.env)) {
          mergedEnv[k] = v;
        }
      }

      return new Promise((resolve) => {
        let settled = false;
        let timedOut = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        let child: ChildProcess;
        try {
          child = spawn(program, [...procArgs], {
            shell: false,
            stdio: [opts?.stdin !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
            ...(opts?.cwd !== undefined ? { cwd: opts.cwd } : {}),
            ...(mergedEnv !== undefined ? { env: mergedEnv } : {}),
          });
        } catch (e) {
          resolve(Result.err(toIoError(e)));
          return;
        }

        const cleanup = (): void => {
          if (timer !== undefined) {
            clearTimeout(timer);
            timer = undefined;
          }
        };

        const outChunks: Buffer[] = [];
        const errChunks: Buffer[] = [];
        let totalBytes = 0;

        const onChunk = (dst: Buffer[]) => (chunk: Buffer): void => {
          if (settled) return;
          totalBytes += chunk.length;
          if (totalBytes > MAX_PROC_OUTPUT_BYTES) {
            settled = true;
            outChunks.length = 0;
            errChunks.length = 0;
            cleanup();
            try {
              child.kill("SIGKILL");
            } catch {
              // ignore kill failure if child already exited
            }
            resolve(
              Result.err({
                code: "EFBIG",
                message: `Proc.run: output exceeded ${MAX_PROC_OUTPUT_BYTES} bytes`,
              }),
            );
            return;
          }
          dst.push(chunk);
        };

        child.stdout?.on("data", onChunk(outChunks));
        child.stderr?.on("data", onChunk(errChunks));

        if (opts?.timeoutMs !== undefined) {
          const delay = Math.min(MAX_TIMEOUT_MS, Math.trunc(opts.timeoutMs));
          timer = setTimeout(() => {
            timer = undefined;
            if (settled) return;
            timedOut = true;
            try {
              child.kill("SIGKILL");
            } catch {
              // ignore kill failure if child already exited
            }
          }, delay);
        }

        child.on("error", (e) => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(Result.err(toIoError(e)));
        });

        child.on("close", (code) => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(
            Result.ok({
              exitCode: code ?? -1,
              stdout: Buffer.concat(outChunks).toString("utf8"),
              stderr: Buffer.concat(errChunks).toString("utf8"),
              timedOut,
            }),
          );
        });

        if (opts?.stdin !== undefined && child.stdin) {
          child.stdin.on("error", () => {
            // child may close stdin or exit before reading full input
          });
          child.stdin.end(opts.stdin);
        }
      });
    },
    env(name) {
      return Object.hasOwn(process.env, name) ? process.env[name] : undefined;
    },
    cwd() {
      return process.cwd();
    },
    args() {
      return fixedArgs ? [...fixedArgs] : process.argv.slice(2);
    },
  };
}

export function createNodeClock(jsOrHost: JsInput): Clock {
  extractJs(jsOrHost, "createNodeClock");
  return {
    __triadCapability: true,
    nowMs() {
      return Date.now();
    },
    monotonicMs() {
      return performance.now();
    },
    sleep(ms) {
      const delay = Number.isFinite(ms) && ms > 0 ? Math.min(ms, MAX_TIMEOUT_MS) : 0;
      return new Promise((resolve) => {
        setTimeout(resolve, delay);
      });
    },
  };
}

export function createNodeRandom(jsOrHost: JsInput): Random {
  extractJs(jsOrHost, "createNodeRandom");
  return {
    __triadCapability: true,
    nextF64() {
      const buf = randomBytes(8);
      const hi = buf.readUInt32LE(0) >>> 5;
      const lo = buf.readUInt32LE(4) >>> 6;
      return (hi * 67_108_864 + lo) / 9_007_199_254_740_992;
    },
    nextU32() {
      return randomBytes(4).readUInt32LE(0);
    },
    fillBytes(dst) {
      if (dst.byteLength > 0) {
        randomFillSync(dst);
      }
    },
  };
}

export function createNodeLog(jsOrHost: JsInput): Log {
  extractJs(jsOrHost, "createNodeLog");
  return {
    __triadCapability: true,
    info(msg) {
      process.stdout.write(`${msg}\n`);
    },
    warn(msg) {
      process.stderr.write(`${msg}\n`);
    },
    error(msg) {
      process.stderr.write(`${msg}\n`);
    },
  };
}

function readNodeRequestBody(req: IncomingMessage): Promise<Uint8Array<ArrayBuffer>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let done = false;
    req.on("data", (chunk: Buffer | string) => {
      if (done) return;
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      totalBytes += buf.length;
      if (totalBytes > MAX_HTTP_BODY_BYTES) {
        done = true;
        chunks.length = 0;
        const err = new Error(`HTTP request body exceeded ${MAX_HTTP_BODY_BYTES} bytes`);
        (err as { code?: string }).code = "EFBIG";
        req.destroy(err);
        reject(err);
        return;
      }
      chunks.push(buf);
    });
    req.on("end", () => {
      if (done) return;
      done = true;
      const joined = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks);
      resolve(toOwnedUint8Array(joined));
    });
    req.on("error", (err) => {
      if (done) return;
      done = true;
      reject(err);
    });
  });
}

export function createNodeHttpClient(jsOrHost: JsInput): HttpClient {
  return createFetchHttpClient(jsOrHost, "createNodeHttpClient");
}

export function createNodeNet(jsOrHost: JsInput): Net {
  const js = extractJs(jsOrHost, "createNodeNet");
  const client = createNodeHttpClient(js);
  return {
    __triadCapability: true,
    __triadHttpClient: true,
    __triadNet: true,
    fetch: client.fetch,
    serve(opts: ServeOptions, handler: HttpHandler): Promise<Result<HttpServer, IoError>> {
      const host = opts.host ?? "127.0.0.1";
      const port = opts.port ?? 0;
      if (host.length === 0) {
        return Promise.resolve(Result.err({ code: "EINVAL", message: "Net.serve: empty host" }));
      }
      if (!Number.isInteger(port) || port < 0 || port > 65535) {
        return Promise.resolve(
          Result.err({ code: "EINVAL", message: `Net.serve: invalid port ${port}` }),
        );
      }

      const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
        let bodyBytes: Uint8Array<ArrayBuffer>;
        try {
          bodyBytes = await readNodeRequestBody(req);
        } catch (e) {
          if (isTrap(e)) {
            if (!res.destroyed) res.destroy();
            throw e;
          }
          if (!res.headersSent && !res.destroyed) {
            res.writeHead(400, { "content-type": "text/plain; charset=utf-8" });
            res.end("Bad Request");
          }
          return;
        }

        const headers: Record<string, string> = {};
        for (const [k, v] of Object.entries(req.headers)) {
          if (v === undefined) continue;
          setSafeRecordProp(headers, k.toLowerCase(), Array.isArray(v) ? v.join(", ") : v);
        }

        const rawUrl = req.url ?? "/";
        const hashIdx = rawUrl.indexOf("#");
        const beforeHash = hashIdx >= 0 ? rawUrl.slice(0, hashIdx) : rawUrl;
        const qIdx = beforeHash.indexOf("?");
        const path = qIdx >= 0 ? beforeHash.slice(0, qIdx) : beforeHash;
        const query = qIdx >= 0 ? beforeHash.slice(qIdx + 1) : "";

        const incoming: IncomingHttpRequest = {
          method: (req.method ?? "GET").toUpperCase(),
          url: rawUrl,
          path,
          query,
          headers,
          body: bodyBytes,
          text(): string {
            return Buffer.from(
              bodyBytes.buffer,
              bodyBytes.byteOffset,
              bodyBytes.byteLength,
            ).toString("utf8");
          },
        };

        try {
          const init = await handler(incoming);
          if (res.writableEnded || res.destroyed) return;
          const status = init.status ?? 200;
          if (init.headers !== undefined) {
            res.writeHead(status, { ...init.headers });
          } else {
            res.writeHead(status);
          }
          if (init.body === undefined) {
            res.end();
          } else if (typeof init.body === "string") {
            res.end(init.body, "utf8");
          } else {
            res.end(init.body);
          }
        } catch (e) {
          if (isTrap(e)) {
            if (!res.destroyed) res.destroy();
            throw e;
          }
          if (!res.headersSent && !res.destroyed) {
            res.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
            res.end("Internal Server Error");
          } else if (!res.destroyed) {
            res.destroy();
          }
        }
      };

      const server: Server = createServer((req, res) => {
        void handleRequest(req, res);
      });

      return new Promise((resolve) => {
        let settled = false;
        const onError = (err: Error): void => {
          if (settled) return;
          settled = true;
          server.off("listening", onListening);
          try {
            server.close();
          } catch {
            // ignore close errors when listen fails
          }
          resolve(Result.err(toIoError(err)));
        };
        const onListening = (): void => {
          if (settled) return;
          settled = true;
          server.off("error", onError);
          const addr = server.address();
          const boundPort = typeof addr === "object" && addr !== null ? addr.port : port;
          const boundHost = typeof addr === "object" && addr !== null ? addr.address : host;
          const urlHost =
            boundHost.includes(":") && !boundHost.startsWith("[") ? `[${boundHost}]` : boundHost;
          let closePromise: Promise<void> | undefined;
          const close = (): Promise<void> => {
            if (closePromise !== undefined) return closePromise;
            closePromise = new Promise<void>((resClose) => {
              const sExt = server as Server & { closeAllConnections?: () => void };
              if (!server.listening) {
                sExt.closeAllConnections?.();
                resClose();
                return;
              }
              server.close(() => {
                resClose();
              });
              sExt.closeAllConnections?.();
            });
            return closePromise;
          };
          resolve(
            Result.ok({
              host: boundHost,
              port: boundPort,
              url: `http://${urlHost}:${boundPort}`,
              close,
              [Symbol.asyncDispose]: close,
            }),
          );
        };
        server.once("error", onError);
        server.once("listening", onListening);
        try {
          server.listen(port, host);
        } catch (e) {
          onError(e instanceof Error ? e : new Error(String(e)));
        }
      });
    },
  };
}

function assertHashAlgo(algo: HashAlgorithm, label: string): void {
  if (algo !== "sha256" && algo !== "md5") {
    trap("T003", `${label}: unsupported hash algorithm '${String(algo)}'`);
  }
}

export function createNodeHash(jsOrHost: JsInput): Hash {
  extractJs(jsOrHost, "createNodeHash");
  return {
    __triadCapability: true,
    digest(algo, data) {
      assertHashAlgo(algo, "Hash.digest");
      const h = createHash(algo);
      return (typeof data === "string" ? h.update(data, "utf8") : h.update(data)).digest("hex");
    },
    digestBytes(algo, data) {
      assertHashAlgo(algo, "Hash.digestBytes");
      const h = createHash(algo);
      return new Uint8Array((typeof data === "string" ? h.update(data, "utf8") : h.update(data)).digest());
    },
    digestFile(algo, path) {
      assertHashAlgo(algo, "Hash.digestFile");
      if (path.length === 0) {
        return Result.err({ code: "ENOENT", message: "ENOENT: no such file or directory, open ''" });
      }
      let fd: number | undefined;
      try {
        fd = openSync(path, "r");
        const h = createHash(algo);
        const buf = Buffer.allocUnsafe(65536);
        while (true) {
          const n = readSync(fd, buf, 0, buf.length, null);
          if (n === 0) break;
          h.update(n === buf.length ? buf : buf.subarray(0, n));
        }
        return Result.ok(h.digest("hex"));
      } catch (e) {
        return Result.err(toIoError(e));
      } finally {
        if (fd !== undefined) {
          try {
            closeSync(fd);
          } catch {
            // ignore close error
          }
        }
      }
    },
    digestFileAsync(algo, path) {
      assertHashAlgo(algo, "Hash.digestFileAsync");
      if (path.length === 0) {
        return Promise.resolve(
          Result.err({ code: "ENOENT", message: "ENOENT: no such file or directory, open ''" }),
        );
      }
      return new Promise<Result<string, IoError>>((resolve) => {
        const h = createHash(algo);
        const stream = createReadStream(path, { highWaterMark: 65536 });
        let settled = false;
        stream.on("data", (chunk: string | Buffer) => {
          h.update(chunk);
        });
        stream.once("end", () => {
          if (settled) return;
          settled = true;
          resolve(Result.ok(h.digest("hex")));
        });
        stream.once("error", (e) => {
          if (settled) return;
          settled = true;
          resolve(Result.err(toIoError(e)));
        });
      });
    },
  };
}

function toZlibError(e: unknown): IoError {
  if (
    typeof e === "object" &&
    e !== null &&
    (e as { readonly code?: unknown }).code === "ERR_BUFFER_TOO_LARGE"
  ) {
    return { code: "EFBIG", message: (e as Error).message };
  }
  return toIoError(e);
}

type ZlibSyncFn = (buf: Buffer | Uint8Array, opts: ZlibOptions) => Buffer;
type ZlibAsyncFn = (
  buf: Buffer | Uint8Array,
  opts: ZlibOptions,
  cb: (err: Error | null, res: Buffer) => void,
) => void;

function toOwnedUint8Array(buf: Buffer): Uint8Array<ArrayBuffer> {
  if (
    buf.buffer instanceof ArrayBuffer &&
    buf.byteOffset === 0 &&
    buf.byteLength === buf.buffer.byteLength
  ) {
    return new Uint8Array(buf.buffer);
  }
  return new Uint8Array(buf);
}

function runZlibSync(
  fn: ZlibSyncFn,
  input: Uint8Array,
  opts: ZlibOptions,
): Result<Uint8Array<ArrayBuffer>, IoError> {
  try {
    return Result.ok(toOwnedUint8Array(fn(input, opts)));
  } catch (e) {
    return Result.err(toZlibError(e));
  }
}

function runZlibAsync(
  fn: ZlibAsyncFn,
  input: Uint8Array,
  opts: ZlibOptions,
): Promise<Result<Uint8Array<ArrayBuffer>, IoError>> {
  return new Promise((resolve) => {
    try {
      fn(input, opts, (err, buf) => {
        if (err) {
          resolve(Result.err(toZlibError(err)));
        } else {
          resolve(Result.ok(toOwnedUint8Array(buf)));
        }
      });
    } catch (e) {
      resolve(Result.err(toZlibError(e)));
    }
  });
}

function toZlibCompressOpts(opts: CompressOptions | undefined): ZlibOptions {
  return opts?.level !== undefined ? { level: opts.level } : {};
}

function toZlibDecompressOpts(opts: DecompressOptions | undefined): ZlibOptions {
  if (opts?.maxOutputBytes === undefined) return {};
  return { maxOutputLength: opts.maxOutputBytes === 0 ? 1 : opts.maxOutputBytes };
}

function enforceZeroMaxOutput(
  res: Result<Uint8Array<ArrayBuffer>, IoError>,
  opts: DecompressOptions | undefined,
): Result<Uint8Array<ArrayBuffer>, IoError> {
  if (opts?.maxOutputBytes === 0 && res.kind === "ok" && res.value.byteLength > 0) {
    return Result.err({
      code: "EFBIG",
      message: "Compress: decompressed output exceeds maxOutputBytes (0)",
    });
  }
  return res;
}

export function createNodeCompress(jsOrHost: JsInput): Compress {
  extractJs(jsOrHost, "createNodeCompress");
  const runCmpSync = (
    fn: ZlibSyncFn,
    data: Uint8Array | string,
    opts?: CompressOptions,
  ): Result<Uint8Array<ArrayBuffer>, IoError> => {
    const err = validateCompressOptions(opts);
    return err ? Result.err(err) : runZlibSync(fn, toBytesInput(data), toZlibCompressOpts(opts));
  };
  const runCmpAsync = (
    fn: ZlibAsyncFn,
    data: Uint8Array | string,
    opts?: CompressOptions,
  ): Promise<Result<Uint8Array<ArrayBuffer>, IoError>> => {
    const err = validateCompressOptions(opts);
    return err
      ? Promise.resolve(Result.err(err))
      : runZlibAsync(fn, toBytesInput(data), toZlibCompressOpts(opts));
  };
  const runDecSync = (
    fn: ZlibSyncFn,
    data: Uint8Array,
    opts?: DecompressOptions,
  ): Result<Uint8Array<ArrayBuffer>, IoError> => {
    const err = validateDecompressOptions(opts);
    return err
      ? Result.err(err)
      : enforceZeroMaxOutput(runZlibSync(fn, data, toZlibDecompressOpts(opts)), opts);
  };
  const runDecAsync = (
    fn: ZlibAsyncFn,
    data: Uint8Array,
    opts?: DecompressOptions,
  ): Promise<Result<Uint8Array<ArrayBuffer>, IoError>> => {
    const err = validateDecompressOptions(opts);
    return err
      ? Promise.resolve(Result.err(err))
      : runZlibAsync(fn, data, toZlibDecompressOpts(opts)).then((res) =>
          enforceZeroMaxOutput(res, opts),
        );
  };

  return {
    __triadCapability: true,
    gzip: (data, opts) => runCmpSync(gzipSync, data, opts),
    gunzip: (data, opts) => runDecSync(gunzipSync, data, opts),
    gzipAsync: (data, opts) => runCmpAsync(gzip, data, opts),
    gunzipAsync: (data, opts) => runDecAsync(gunzip, data, opts),
    deflate: (data, opts) => runCmpSync(deflateSync, data, opts),
    inflate: (data, opts) => runDecSync(inflateSync, data, opts),
    deflateAsync: (data, opts) => runCmpAsync(deflate, data, opts),
    inflateAsync: (data, opts) => runDecAsync(inflate, data, opts),
  };
}

export function createNodeStd(host: {
  readonly js: Js;
  readonly args?: readonly string[];
}): NodeStdCaps {
  const js = assertValidJsHost(host, "createNodeStd");
  const net = createNodeNet(js);
  return {
    fs: createNodeFs(js),
    proc: createNodeProc(js, host.args),
    clock: createNodeClock(js),
    random: createNodeRandom(js),
    log: createNodeLog(js),
    http: net,
    net,
    hash: createNodeHash(js),
    compress: createNodeCompress(js),
  };
}
