import { createRequire } from "node:module";
import { Result } from "@kw4r3n/triad-core";
import {
  buildCachedNodeApiAddon,
  findNodeIncludeDirPath,
  materializeEmbeddedNodeApiHeaders,
  probeCCompilerVersion,
  resolveAddonCacheDir,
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
  const res = resolveAddonCacheDir({
    ...(override && override.length > 0 ? { envDir: override } : {}),
    subdirs: ["triadscript", "std"],
    darwinLibraryCaches: true,
  });
  return res.ok ? res.dir : undefined;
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

  const cacheDir = resolveCacheDir();
  const ccTool = resolveToolCommandArgs(process.env.CC || "cc");
  if (!cacheDir || !ccTool) {
    addonState = "unavailable";
    return undefined;
  }
  let nodeInc = findNodeIncludeDirPath({ includeUsrLocal: true });
  if (!nodeInc) {
    try {
      nodeInc = materializeEmbeddedNodeApiHeaders(cacheDir);
    } catch {
      addonState = "unavailable";
      return undefined;
    }
  }

  const verProbe = probeCCompilerVersion(ccTool);
  if (!verProbe.ok || verProbe.status !== 0) {
    addonState = "unavailable";
    return undefined;
  }

  const buildParams = {
    label: "@kw4r3n/triad-std",
    outPrefix: "triad-std-walk",
    cSource: WALK_ADDON_C_SOURCE,
    cacheDir,
    ccTool,
    ccVersion: verProbe.version,
    nodeInc,
  };
  const built = buildCachedNodeApiAddon(buildParams);
  if (!built.ok) {
    addonState = "unavailable";
    return undefined;
  }

  const tryRequire = (addonPath: string): NativeWalkAddon | undefined => {
    try {
      const loaded = nodeRequire(addonPath) as Partial<NativeWalkAddon> | null;
      if (loaded && typeof loaded.walkNative === "function" && typeof loaded.walkNativeAsync === "function") {
        return loaded as NativeWalkAddon;
      }
    } catch {
      // fall through
    }
    return undefined;
  };

  let loaded = tryRequire(built.outPath);
  if (!loaded && built.hadCached) {
    const rebuilt = buildCachedNodeApiAddon({ ...buildParams, forceRebuild: true });
    if (rebuilt.ok) loaded = tryRequire(rebuilt.outPath);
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

function unwrapWalkRaw(
  raw: NativeWalkRawResult,
  onError: WalkOptions["onError"],
): Result<never, IoError> | undefined {
  if (raw.fatalCode !== undefined) {
    return Result.err({
      code: raw.fatalCode,
      message: raw.fatalMessage ?? `${raw.fatalCode}: Fs.walk failed`,
    });
  }
  emitNativeWalkErrors(raw, onError);
  return undefined;
}

function decodeNativeWalkResult(
  raw: NativeWalkRawResult,
  opts: WalkOptions | undefined,
): Result<WalkEntry[], IoError> {
  const errRes = unwrapWalkRaw(raw, opts?.onError);
  if (errRes) return errRes;

  const n = raw.entryCount;
  if (n === 0) return Result.ok([]);

  const includeStat = opts?.includeStat === true;
  const hasLinks = opts?.readLinks === true && raw.linkCount > 0;
  const paths = Buffer.from(raw.pathsBuf!).toString("utf8").split("\0", n);
  const kinds = new Uint8Array(raw.kindsBuf!);
  const sizes = includeStat ? new BigInt64Array(raw.sizesBuf!) : undefined;
  const mtimes = includeStat ? new Float64Array(raw.mtimesBuf!) : undefined;
  const metas = includeStat ? new Uint32Array(raw.metasBuf!) : undefined;
  const linkFlags = hasLinks ? new Uint8Array(raw.linkFlagsBuf!) : undefined;
  const links = hasLinks ? Buffer.from(raw.linksBuf!).toString("utf8").split("\0", raw.linkCount) : undefined;
  const out = new Array<WalkEntry>(n);
  let linkIdx = 0;

  for (let i = 0; i < n; i += 1) {
    const path = paths[i]!;
    const name = baseNameOf(path);
    const kind = KIND_TABLE[kinds[i]!]!;
    const mOff = i * 3;
    const stat: FileStat | undefined = includeStat
      ? {
          kind,
          size: sizes![i]!,
          mtimeMs: mtimes![i]!,
          mode: metas![mOff]!,
          uid: metas![mOff + 1]!,
          gid: metas![mOff + 2]!,
        }
      : undefined;
    const linkTarget = hasLinks && linkFlags![i] === 1 ? links![linkIdx++]! : undefined;
    out[i] =
      stat !== undefined && linkTarget !== undefined
        ? { path, name, kind, stat, linkTarget }
        : stat !== undefined
          ? { path, name, kind, stat }
          : linkTarget !== undefined
            ? { path, name, kind, linkTarget }
            : { path, name, kind };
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
  const errRes = unwrapWalkRaw(raw, opts?.onError);
  if (errRes) return errRes;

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
