import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes, randomFillSync } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { basename, dirname, join } from "node:path";
import { Result, isTrap, type Js } from "@kw4r3n/triad-core";
import type {
  Clock,
  DirEntry,
  Fs,
  FsEntryKind,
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
} from "./types.ts";
import {
  assertValidJsHost,
  errorToIoError,
  extractJs,
  setSafeRecordProp,
  type JsInput,
} from "./shared.ts";
import { createFetchHttpClient } from "./browser.ts";

export interface NodeStdCaps {
  readonly fs: Fs;
  readonly proc: Proc;
  readonly clock: Clock;
  readonly random: Random;
  readonly log: Log;
  readonly http: HttpClient;
  readonly net: Net;
}

const MAX_PROC_OUTPUT_BYTES = 16 * 1024 * 1024;
const MAX_HTTP_BODY_BYTES = 64 * 1024 * 1024;
const MAX_TIMEOUT_MS = 2_147_483_647;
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
        const buf = readFileSync(path);
        return Result.ok(new Uint8Array(buf));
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
        const st = lstatSync(path, { bigint: true });
        return Result.ok({
          kind: entryKindOf(st),
          size: st.size,
          mtimeMs: Number(st.mtimeMs),
        });
      } catch (e) {
        return Result.err(toIoError(e));
      }
    },
    readDir(path) {
      try {
        const entries = readdirSync(path, { withFileTypes: true }).map(
          (dirent): DirEntry => ({
            name: dirent.name,
            kind: entryKindOf(dirent),
          }),
        );
        entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
        return Result.ok(entries);
      } catch (e) {
        return Result.err(toIoError(e));
      }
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

      let mergedEnv: NodeJS.ProcessEnv | undefined;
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
      resolve(new Uint8Array(Buffer.concat(chunks)));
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
  };
}
