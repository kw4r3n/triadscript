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
import { basename, dirname, join } from "node:path";
import { Result, trap, type Js } from "@triad/core";
import type {
  Clock,
  DirEntry,
  Fs,
  FsEntryKind,
  IoError,
  Log,
  Proc,
  ProcOptions,
  ProcOutput,
  Random,
} from "./types.ts";

export interface NodeStdCaps {
  readonly fs: Fs;
  readonly proc: Proc;
  readonly clock: Clock;
  readonly random: Random;
  readonly log: Log;
}

const MAX_PROC_OUTPUT_BYTES = 16 * 1024 * 1024;
const MAX_TIMEOUT_MS = 2_147_483_647;
let atomicTempSeq = 0;

function assertValidJs(js: Js, caller: string): void {
  const rec = js as {
    readonly __triadJs?: unknown;
    readonly try?: unknown;
    readonly tryAsync?: unknown;
  };
  if (
    !js ||
    typeof js !== "object" ||
    rec.__triadJs !== true ||
    typeof rec.try !== "function" ||
    typeof rec.tryAsync !== "function"
  ) {
    trap("T003", `${caller}: expected valid Js capability`);
  }
}

function toIoError(e: unknown): IoError {
  if (typeof e === "object" && e !== null) {
    const rec = e as { readonly code?: unknown; readonly message?: unknown };
    return {
      code: typeof rec.code === "string" ? rec.code : "EIO",
      message: typeof rec.message === "string" ? rec.message : String(e),
    };
  }
  return { code: "EIO", message: String(e) };
}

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

export function createNodeFs(js: Js): Fs {
  assertValidJs(js, "createNodeFs");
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

export function createNodeProc(js: Js, args?: readonly string[]): Proc {
  assertValidJs(js, "createNodeProc");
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

export function createNodeClock(js: Js): Clock {
  assertValidJs(js, "createNodeClock");
  return {
    __triadCapability: true,
    nowMs() {
      return Date.now();
    },
    sleep(ms) {
      const delay = Number.isFinite(ms) && ms > 0 ? Math.min(ms, MAX_TIMEOUT_MS) : 0;
      return new Promise((resolve) => {
        setTimeout(resolve, delay);
      });
    },
  };
}

export function createNodeRandom(js: Js): Random {
  assertValidJs(js, "createNodeRandom");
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

export function createNodeLog(js: Js): Log {
  assertValidJs(js, "createNodeLog");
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

export function createNodeStd(host: {
  readonly js: Js;
  readonly args?: readonly string[];
}): NodeStdCaps {
  if (!host || typeof host !== "object") {
    trap("T003", "createNodeStd: expected host object with valid Js capability");
  }
  assertValidJs(host.js, "createNodeStd");
  return {
    fs: createNodeFs(host.js),
    proc: createNodeProc(host.js, host.args),
    clock: createNodeClock(host.js),
    random: createNodeRandom(host.js),
    log: createNodeLog(host.js),
  };
}
