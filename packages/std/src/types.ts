import type { Capability, Result } from "@kw4r3n/triad-core";

/** Error payload of fallible std operations (`Result<T, IoError>`); `code` is a stable string, `message` is for humans. */
export interface IoError {
  readonly code: string;
  readonly message: string;
}

/** Error payload of `Json.parse` / `Json.stringify` (`Result<T, JsonError>`). */
export interface JsonError {
  readonly code: string;
  readonly message: string;
}

export type FsEntryKind = "file" | "dir" | "symlink" | "other";

export interface DirEntry {
  readonly name: string;
  readonly kind: FsEntryKind;
}

export interface FileStat {
  readonly kind: FsEntryKind;
  readonly size: bigint;
  readonly mtimeMs: number;
  readonly mode?: number;
  readonly uid?: number;
  readonly gid?: number;
}

export interface WalkEntry {
  readonly path: string;
  readonly name: string;
  readonly kind: FsEntryKind;
  readonly stat?: FileStat;
  readonly linkTarget?: string;
}

export const WalkKind = {
  File: 0,
  Dir: 1,
  Symlink: 2,
  Other: 3,
} as const;

export type WalkKindCode = (typeof WalkKind)[keyof typeof WalkKind];

export interface WalkColumns {
  readonly count: number;
  readonly linkCount: number;
  readonly pathsBuf: Uint8Array<ArrayBuffer>;
  readonly kinds: Uint8Array<ArrayBuffer>;
  readonly sizes?: BigInt64Array<ArrayBuffer>;
  readonly mtimesMs?: Float64Array<ArrayBuffer>;
  readonly metas?: Uint32Array<ArrayBuffer>;
  readonly linkFlags?: Uint8Array<ArrayBuffer>;
  readonly linksBuf?: Uint8Array<ArrayBuffer>;
}

export interface WalkError {
  readonly path: string;
  readonly error: IoError;
}

export interface WalkOptions {
  /** Exact paths or glob patterns (`*` matches within a segment, `**` across segments, `?` one char) to prune before descending. */
  readonly ignore?: readonly string[];
  /** Populate `stat` (`lstat`) for every entry (default `false`; dirent-only walk avoids per-file `lstat`). */
  readonly includeStat?: boolean;
  /** Populate `linkTarget` (`readlink`) for symlink entries (default `false`). */
  readonly readLinks?: boolean;
  /** Maximum directory depth (`0` = direct children of `root` only; omitted = unlimited). */
  readonly maxDepth?: number;
  /** Skip unreadable entries/subdirectories instead of aborting the walk (default `true`). */
  readonly skipErrors?: boolean;
  /** Invoked for each skipped unreadable entry/directory when `skipErrors` is not `false`. */
  readonly onError?: (err: WalkError) => void;
  /** Sort returned entries lexicographically by `path` (default `false`). */
  readonly sort?: boolean;
}

/** `[managed]` File-system capability (replaces ambient `node:fs`); all fallible calls return `Result<T, IoError>`. Use `FakeFs` in tests. */
export interface Fs extends Capability {
  readText(path: string): Result<string, IoError>;
  writeText(path: string, text: string): Result<void, IoError>;
  writeTextAtomic(path: string, text: string): Result<void, IoError>;
  readBytes(path: string): Result<Uint8Array<ArrayBuffer>, IoError>;
  writeBytes(path: string, data: Uint8Array): Result<void, IoError>;
  writeBytesAtomic(path: string, data: Uint8Array): Result<void, IoError>;
  exists(path: string): boolean;
  stat(path: string): Result<FileStat, IoError>;
  readDir(path: string): Result<DirEntry[], IoError>;
  readLink(path: string): Result<string, IoError>;
  walk(root: string, opts?: WalkOptions): Result<WalkEntry[], IoError>;
  walkAsync(root: string, opts?: WalkOptions): Promise<Result<WalkEntry[], IoError>>;
  walkColumns(root: string, opts?: WalkOptions): Result<WalkColumns, IoError>;
  walkColumnsAsync(root: string, opts?: WalkOptions): Promise<Result<WalkColumns, IoError>>;
  mkdir(path: string, opts?: { readonly recursive?: boolean }): Result<void, IoError>;
  remove(path: string, opts?: { readonly recursive?: boolean }): Result<void, IoError>;
  rename(from: string, to: string): Result<void, IoError>;
}

export type HashAlgorithm = "sha256" | "md5";

/** `[managed]` Cryptographic hash capability (`sha256` / `md5`) backed by native OpenSSL in Node; replaces ambient `node:crypto` (`E5001`). */
export interface Hash extends Capability {
  digest(algo: HashAlgorithm, data: Uint8Array | string): string;
  digestBytes(algo: HashAlgorithm, data: Uint8Array | string): Uint8Array<ArrayBuffer>;
  digestFile(algo: HashAlgorithm, path: string): Result<string, IoError>;
  digestFileAsync(algo: HashAlgorithm, path: string): Promise<Result<string, IoError>>;
}

export interface CompressOptions {
  /** zlib compression level `0..9` (default `6`). */
  readonly level?: number;
}

export interface DecompressOptions {
  /** Upper bound on decompressed byte length (returns `EFBIG` error if exceeded). */
  readonly maxOutputBytes?: number;
}

/** `[managed]` Gzip / zlib-wrapped Deflate (RFC 1950) capability backed by native zlib / libuv in Node; replaces ambient `node:zlib` (`E5001`). */
export interface Compress extends Capability {
  gzip(data: Uint8Array | string, opts?: CompressOptions): Result<Uint8Array<ArrayBuffer>, IoError>;
  gunzip(data: Uint8Array, opts?: DecompressOptions): Result<Uint8Array<ArrayBuffer>, IoError>;
  gzipAsync(
    data: Uint8Array | string,
    opts?: CompressOptions,
  ): Promise<Result<Uint8Array<ArrayBuffer>, IoError>>;
  gunzipAsync(
    data: Uint8Array,
    opts?: DecompressOptions,
  ): Promise<Result<Uint8Array<ArrayBuffer>, IoError>>;
  deflate(
    data: Uint8Array | string,
    opts?: CompressOptions,
  ): Result<Uint8Array<ArrayBuffer>, IoError>;
  inflate(data: Uint8Array, opts?: DecompressOptions): Result<Uint8Array<ArrayBuffer>, IoError>;
  deflateAsync(
    data: Uint8Array | string,
    opts?: CompressOptions,
  ): Promise<Result<Uint8Array<ArrayBuffer>, IoError>>;
  inflateAsync(
    data: Uint8Array,
    opts?: DecompressOptions,
  ): Promise<Result<Uint8Array<ArrayBuffer>, IoError>>;
}

export interface ProcOptions {
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly stdin?: string;
  readonly timeoutMs?: number;
}

export interface ProcOutput {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
}

/** `[managed]` Process capability (spawn programs, env, cwd, args); replaces ambient `process` (`E5001`). Use `FakeProc` in tests. */
export interface Proc extends Capability {
  run(
    program: string,
    args: readonly string[],
    opts?: ProcOptions,
  ): Promise<Result<ProcOutput, IoError>>;
  env(name: string): string | undefined;
  cwd(): string;
  args(): readonly string[];
}

/** `[managed]` Time capability (`nowMs` wall-clock ms, `monotonicMs` monotonic ms, `sleep`); replaces ambient `Date` / `setTimeout` (`E5001`). Use `FakeClock` in tests. */
export interface Clock extends Capability {
  nowMs(): number;
  monotonicMs(): number;
  sleep(ms: number): Promise<void>;
}

/** `[managed]` Randomness capability; replaces ambient `Math.random` / `crypto` (`E5001`). Use `SeededRandom` in tests. */
export interface Random extends Capability {
  nextF64(): number;
  nextU32(): number;
  fillBytes(dst: Uint8Array): void;
}

/** `[managed]` Logging capability; replaces ambient `console` (`E5001`). Use `MemoryLog` in tests. */
export interface Log extends Capability {
  info(msg: string): void;
  warn(msg: string): void;
  error(msg: string): void;
}

export type HttpMethod = "GET" | "POST" | "PUT" | "DELETE" | "PATCH" | "HEAD" | "OPTIONS";

export type HttpBody = string | Uint8Array;

export type HttpHeaders = Readonly<Record<string, string>>;

export interface HttpRequest {
  readonly url: string;
  readonly method?: HttpMethod;
  readonly headers?: HttpHeaders;
  readonly body?: HttpBody;
  readonly timeoutMs?: number;
}

export interface HttpResponse {
  readonly status: number;
  readonly headers: HttpHeaders;
  readonly body: Uint8Array<ArrayBuffer>;
  text(): string;
}

export interface IncomingHttpRequest {
  readonly method: string;
  readonly url: string;
  readonly path: string;
  readonly query: string;
  readonly headers: HttpHeaders;
  readonly body: Uint8Array<ArrayBuffer>;
  text(): string;
}

export interface HttpResponseInit {
  readonly status?: number;
  readonly headers?: HttpHeaders;
  readonly body?: HttpBody;
}

export type HttpHandler = (req: IncomingHttpRequest) => HttpResponseInit | Promise<HttpResponseInit>;

export interface ServeOptions {
  readonly host?: string;
  readonly port?: number;
}

export interface HttpServer extends AsyncDisposable {
  readonly host: string;
  readonly port: number;
  readonly url: string;
  close(): Promise<void>;
  [Symbol.asyncDispose](): Promise<void>;
}

/** `[managed]` HTTP client capability; replaces ambient `fetch` (`E5001`); returns `Result<HttpResponse, IoError>`. */
export interface HttpClient extends Capability {
  readonly __triadHttpClient: true;
  fetch(req: string | HttpRequest): Promise<Result<HttpResponse, IoError>>;
}

/** `[managed]` HTTP client plus `serve(...)` server capability (Node only). Use `FakeNet` in tests. */
export interface Net extends HttpClient {
  readonly __triadNet: true;
  serve(opts: ServeOptions, handler: HttpHandler): Promise<Result<HttpServer, IoError>>;
}

/** Parsed URL components returned by `Url.parse` and accepted by `Url.format`. */
export interface UrlParts {
  readonly scheme: string;
  readonly host: string;
  readonly port?: number;
  readonly path: string;
  readonly query?: string;
  readonly fragment?: string;
}

/** Error payload of `Url.parse` (`Result<UrlParts, UrlError>`). */
export interface UrlError {
  readonly message: string;
  readonly input: string;
}
