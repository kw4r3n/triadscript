import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";
import { Result } from "@kw4r3n/triad-core";
import {
  ensurePrivateCacheDirResult,
  findNodeIncludeDirPath,
  resolveToolCommandArgs,
} from "@kw4r3n/triad-core/internal/native-build";
import type {
  FileStat,
  FsEntryKind,
  IoError,
  WalkColumns,
  WalkEntry,
  WalkOptions,
} from "./types.ts";
import { validateWalkOptions } from "./walk.ts";
import { WALK_ADDON_C_SOURCE } from "./walk-addon-c.ts";

export { WALK_ADDON_C_SOURCE };

interface NativeWalkRawResult {
  readonly fatalCode?: string;
  readonly fatalMessage?: string;
  readonly entryCount: number;
  readonly linkCount: number;
  readonly errorCount: number;
  readonly pathsBuf?: ArrayBuffer;
  readonly kindsBuf?: ArrayBuffer;
  readonly sizesBuf?: ArrayBuffer;
  readonly mtimesBuf?: ArrayBuffer;
  readonly metasBuf?: ArrayBuffer;
  readonly linksBuf?: ArrayBuffer;
  readonly linkFlagsBuf?: ArrayBuffer;
  readonly errorCodesBuf?: ArrayBuffer;
  readonly errorMsgsBuf?: ArrayBuffer;
  readonly errorPathsBuf?: ArrayBuffer;
}

interface NativeWalkAddon {
  walkNative(
    root: string,
    ignorePatterns: readonly string[],
    includeStat: boolean,
    readLinks: boolean,
    maxDepth: number,
    skipErrors: boolean,
    collectErrors: boolean,
    sortEntries: boolean,
  ): NativeWalkRawResult;
  walkNativeAsync(
    root: string,
    ignorePatterns: readonly string[],
    includeStat: boolean,
    readLinks: boolean,
    maxDepth: number,
    skipErrors: boolean,
    collectErrors: boolean,
    sortEntries: boolean,
  ): Promise<NativeWalkRawResult>;
}

const KIND_TABLE: readonly FsEntryKind[] = ["file", "dir", "symlink", "other"];
const nodeRequire = createRequire(import.meta.url);

let addonState: "unloaded" | "unavailable" | NativeWalkAddon = "unloaded";

function resolveCacheDir(): string | undefined {
  const override = process.env.TRIAD_STD_CACHE_DIR?.trim();
  const raw =
    override && override.length > 0
      ? override
      : process.env.XDG_CACHE_HOME && process.env.XDG_CACHE_HOME.trim().length > 0
        ? join(process.env.XDG_CACHE_HOME, "triadscript", "std")
        : process.platform === "darwin"
          ? join(homedir(), "Library", "Caches", "triadscript", "std")
          : join(homedir(), ".cache", "triadscript", "std");
  const res = ensurePrivateCacheDirResult(raw);
  return res.ok ? res.dir : undefined;
}

function compileNativeWalkAddon(
  cacheDir: string,
  outPath: string,
  ccTool: { readonly bin: string; readonly args: readonly string[] },
  nodeInc: string,
): boolean {
  const suffix = `${process.pid}-${randomBytes(6).toString("hex")}`;
  const tmpC = join(cacheDir, `.tmp-walk-${suffix}.c`);
  const tmpNode = join(cacheDir, `.tmp-walk-${suffix}.node`);
  let renamed = false;
  try {
    writeFileSync(tmpC, WALK_ADDON_C_SOURCE, { encoding: "utf8", mode: 0o600 });
    const platformFlags =
      process.platform === "darwin"
        ? ["-dynamiclib", "-undefined", "dynamic_lookup", "-fPIC"]
        : ["-shared", "-fPIC", "-pthread"];
    const compRes = spawnSync(
      ccTool.bin,
      [...ccTool.args, "-std=gnu11", "-O2", ...platformFlags, `-I${nodeInc}`, tmpC, "-o", tmpNode],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 60_000 },
    );
    if (compRes.error || compRes.status !== 0) return false;
    renameSync(tmpNode, outPath);
    renamed = true;
    return true;
  } catch {
    return false;
  } finally {
    rmSync(tmpC, { force: true });
    if (!renamed) rmSync(tmpNode, { force: true });
  }
}

/** @internal */
export function resetNativeWalkAddonCacheForTest(): void {
  addonState = "unloaded";
}

function loadNativeWalkAddon(): NativeWalkAddon | undefined {
  if (addonState === "unavailable") return undefined;
  if (addonState !== "unloaded") return addonState;

  if (process.platform !== "linux" && process.platform !== "darwin") {
    addonState = "unavailable";
    return undefined;
  }

  const nodeInc = findNodeIncludeDirPath({ includeUsrLocal: true, fromUrl: import.meta.url });
  const cacheDir = resolveCacheDir();
  const ccTool = resolveToolCommandArgs(process.env.CC || "cc");
  if (!nodeInc || !cacheDir || !ccTool) {
    addonState = "unavailable";
    return undefined;
  }

  const verRes = spawnSync(ccTool.bin, [...ccTool.args, "--version"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 10_000,
  });
  if (verRes.error) {
    addonState = "unavailable";
    return undefined;
  }
  const ccVersion = `${verRes.stdout ?? ""}\n${verRes.stderr ?? ""}`.split(/\r?\n/)[0]?.trim() ?? "";

  const h = createHash("sha256");
  for (const part of [
    WALK_ADDON_C_SOURCE,
    ccTool.bin,
    ccTool.args.join("\0"),
    ccVersion,
    nodeInc,
    process.platform,
    process.arch,
    process.versions.modules ?? "",
  ]) {
    h.update(part);
    h.update("\0");
  }
  const hash = h.digest("hex").slice(0, 32);
  const outPath = join(cacheDir, `triad-std-walk-${hash}.node`);

  const hadCached = existsSync(outPath);
  if (!hadCached && !compileNativeWalkAddon(cacheDir, outPath, ccTool, nodeInc)) {
    addonState = "unavailable";
    return undefined;
  }

  const tryRequire = (): NativeWalkAddon | undefined => {
    try {
      const loaded = nodeRequire(outPath) as Partial<NativeWalkAddon> | null;
      if (loaded && typeof loaded.walkNative === "function" && typeof loaded.walkNativeAsync === "function") {
        return loaded as NativeWalkAddon;
      }
    } catch {
      // fall through
    }
    return undefined;
  };

  let loaded = tryRequire();
  if (!loaded && hadCached) {
    try {
      rmSync(outPath, { force: true });
    } catch {
      // ignore remove failure
    }
    if (compileNativeWalkAddon(cacheDir, outPath, ccTool, nodeInc)) {
      loaded = tryRequire();
    }
  }
  if (loaded) {
    addonState = loaded;
    return loaded;
  }
  addonState = "unavailable";
  return undefined;
}

function baseNameOf(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash >= 0 ? path.slice(slash + 1) : path;
}

function emitNativeWalkErrors(
  raw: NativeWalkRawResult,
  onError: WalkOptions["onError"],
): void {
  if (onError !== undefined && raw.errorCount > 0) {
    const errCount = raw.errorCount;
    const codes = Buffer.from(raw.errorCodesBuf!).toString("utf8").split("\0", errCount);
    const msgs = Buffer.from(raw.errorMsgsBuf!).toString("utf8").split("\0", errCount);
    const errPaths = Buffer.from(raw.errorPathsBuf!).toString("utf8").split("\0", errCount);
    for (let i = 0; i < errCount; i += 1) {
      onError({
        path: errPaths[i]!,
        error: { code: codes[i]!, message: msgs[i]! },
      });
    }
  }
}

function decodeNativeWalkResult(
  raw: NativeWalkRawResult,
  opts: WalkOptions | undefined,
): Result<WalkEntry[], IoError> {
  const includeStat = opts?.includeStat === true;
  const readLinks = opts?.readLinks === true;

  if (raw.fatalCode !== undefined) {
    return Result.err({
      code: raw.fatalCode,
      message: raw.fatalMessage ?? `${raw.fatalCode}: Fs.walk failed`,
    });
  }

  emitNativeWalkErrors(raw, opts?.onError);

  const n = raw.entryCount;
  if (n === 0) return Result.ok([]);

  const paths = Buffer.from(raw.pathsBuf!).toString("utf8").split("\0", n);
  const kinds = new Uint8Array(raw.kindsBuf!);
  const out = new Array<WalkEntry>(n);

  if (includeStat) {
    const sizes = new BigInt64Array(raw.sizesBuf!);
    const mtimes = new Float64Array(raw.mtimesBuf!);
    const metas = new Uint32Array(raw.metasBuf!);
    if (readLinks && raw.linkCount > 0) {
      const linkFlags = new Uint8Array(raw.linkFlagsBuf!);
      const links = Buffer.from(raw.linksBuf!).toString("utf8").split("\0", raw.linkCount);
      let linkIdx = 0;
      for (let i = 0; i < n; i += 1) {
        const path = paths[i]!;
        const kind = KIND_TABLE[kinds[i]!]!;
        const mOff = i * 3;
        const stat: FileStat = {
          kind,
          size: sizes[i]!,
          mtimeMs: mtimes[i]!,
          mode: metas[mOff]!,
          uid: metas[mOff + 1]!,
          gid: metas[mOff + 2]!,
        };
        if (linkFlags[i] === 1) {
          out[i] = { path, name: baseNameOf(path), kind, stat, linkTarget: links[linkIdx++]! };
        } else {
          out[i] = { path, name: baseNameOf(path), kind, stat };
        }
      }
    } else {
      for (let i = 0; i < n; i += 1) {
        const path = paths[i]!;
        const kind = KIND_TABLE[kinds[i]!]!;
        const mOff = i * 3;
        out[i] = {
          path,
          name: baseNameOf(path),
          kind,
          stat: {
            kind,
            size: sizes[i]!,
            mtimeMs: mtimes[i]!,
            mode: metas[mOff]!,
            uid: metas[mOff + 1]!,
            gid: metas[mOff + 2]!,
          },
        };
      }
    }
  } else if (readLinks && raw.linkCount > 0) {
    const linkFlags = new Uint8Array(raw.linkFlagsBuf!);
    const links = Buffer.from(raw.linksBuf!).toString("utf8").split("\0", raw.linkCount);
    let linkIdx = 0;
    for (let i = 0; i < n; i += 1) {
      const path = paths[i]!;
      const kind = KIND_TABLE[kinds[i]!]!;
      if (linkFlags[i] === 1) {
        out[i] = { path, name: baseNameOf(path), kind, linkTarget: links[linkIdx++]! };
      } else {
        out[i] = { path, name: baseNameOf(path), kind };
      }
    }
  } else {
    for (let i = 0; i < n; i += 1) {
      const path = paths[i]!;
      out[i] = { path, name: baseNameOf(path), kind: KIND_TABLE[kinds[i]!]! };
    }
  }

  return Result.ok(out);
}

function prepareNativeWalk(
  baseDir: string,
  opts: WalkOptions | undefined,
):
  | { readonly addon: NativeWalkAddon; readonly args: Parameters<NativeWalkAddon["walkNative"]> }
  | { readonly err: IoError }
  | undefined {
  if (process.env.TRIAD_STD_NATIVE_WALK === "0") return undefined;
  const optErr = validateWalkOptions(opts);
  if (optErr) return { err: optErr };

  const addon = loadNativeWalkAddon();
  if (!addon) return undefined;

  const maxDepth = opts?.maxDepth === undefined ? -1 : Math.min(opts.maxDepth, 0x7fff_ffff);
  return {
    addon,
    args: [
      baseDir,
      opts?.ignore ?? [],
      opts?.includeStat === true,
      opts?.readLinks === true,
      maxDepth,
      opts?.skipErrors !== false,
      opts?.onError !== undefined,
      opts?.sort === true,
    ],
  };
}

/**
 * `[managed]` Runs the parallel C11/Node-API walker on Linux/macOS when available.
 * Returns `undefined` when disabled (`TRIAD_STD_NATIVE_WALK=0`) or unavailable so caller falls back to JS.
 */
export function runNativeWalk(
  baseDir: string,
  opts: WalkOptions | undefined,
): Result<WalkEntry[], IoError> | undefined {
  const prep = prepareNativeWalk(baseDir, opts);
  if (prep === undefined) return undefined;
  if ("err" in prep) return Result.err(prep.err);
  return decodeNativeWalkResult(prep.addon.walkNative(...prep.args), opts);
}

/**
 * `[managed]` Runs the parallel C11/Node-API walker asynchronously off the JS event loop via `napi_async_work`.
 * Returns `undefined` when disabled (`TRIAD_STD_NATIVE_WALK=0`) or unavailable so caller falls back to JS.
 */
export function runNativeWalkAsync(
  baseDir: string,
  opts: WalkOptions | undefined,
): Promise<Result<WalkEntry[], IoError>> | undefined {
  const prep = prepareNativeWalk(baseDir, opts);
  if (prep === undefined) return undefined;
  if ("err" in prep) return Promise.resolve(Result.err(prep.err));
  return prep.addon.walkNativeAsync(...prep.args).then((raw) => decodeNativeWalkResult(raw, opts));
}

function decodeNativeWalkColumns(
  raw: NativeWalkRawResult,
  opts: WalkOptions | undefined,
): Result<WalkColumns, IoError> {
  if (raw.fatalCode !== undefined) {
    return Result.err({
      code: raw.fatalCode,
      message: raw.fatalMessage ?? `${raw.fatalCode}: Fs.walk failed`,
    });
  }

  emitNativeWalkErrors(raw, opts?.onError);

  const count = raw.entryCount;
  const includeStat = opts?.includeStat === true;
  const readLinks = opts?.readLinks === true;

  if (count === 0) {
    return Result.ok({
      count: 0,
      linkCount: 0,
      pathsBuf: new Uint8Array(0),
      kinds: new Uint8Array(0),
      ...(includeStat
        ? {
            sizes: new BigInt64Array(0),
            mtimesMs: new Float64Array(0),
            metas: new Uint32Array(0),
          }
        : {}),
      ...(readLinks
        ? {
            linkFlags: new Uint8Array(0),
            linksBuf: new Uint8Array(0),
          }
        : {}),
    });
  }

  return Result.ok({
    count,
    linkCount: raw.linkCount,
    pathsBuf: new Uint8Array(raw.pathsBuf!),
    kinds: new Uint8Array(raw.kindsBuf!),
    ...(includeStat
      ? {
          sizes: new BigInt64Array(raw.sizesBuf!),
          mtimesMs: new Float64Array(raw.mtimesBuf!),
          metas: new Uint32Array(raw.metasBuf!),
        }
      : {}),
    ...(readLinks
      ? {
          linkFlags: new Uint8Array(raw.linkFlagsBuf!),
          linksBuf: raw.linksBuf ? new Uint8Array(raw.linksBuf) : new Uint8Array(0),
        }
      : {}),
  });
}

/**
 * `[managed]` Runs the parallel C11/Node-API walker returning zero-copy columnar typed arrays.
 * Returns `undefined` when disabled (`TRIAD_STD_NATIVE_WALK=0`) or unavailable so caller falls back to JS.
 */
export function runNativeWalkColumns(
  baseDir: string,
  opts: WalkOptions | undefined,
): Result<WalkColumns, IoError> | undefined {
  const prep = prepareNativeWalk(baseDir, opts);
  if (prep === undefined) return undefined;
  if ("err" in prep) return Result.err(prep.err);
  return decodeNativeWalkColumns(prep.addon.walkNative(...prep.args), opts);
}

/**
 * `[managed]` Runs the parallel C11/Node-API walker asynchronously off the JS event loop returning zero-copy columnar typed arrays.
 * Returns `undefined` when disabled (`TRIAD_STD_NATIVE_WALK=0`) or unavailable so caller falls back to JS.
 */
export function runNativeWalkColumnsAsync(
  baseDir: string,
  opts: WalkOptions | undefined,
): Promise<Result<WalkColumns, IoError>> | undefined {
  const prep = prepareNativeWalk(baseDir, opts);
  if (prep === undefined) return undefined;
  if ("err" in prep) return Promise.resolve(Result.err(prep.err));
  return prep.addon.walkNativeAsync(...prep.args).then((raw) => decodeNativeWalkColumns(raw, opts));
}
