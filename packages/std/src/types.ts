import type { Capability, Result } from "@kw4r3n/triad-core";

export interface IoError {
  readonly code: string;
  readonly message: string;
}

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
}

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
  mkdir(path: string, opts?: { readonly recursive?: boolean }): Result<void, IoError>;
  remove(path: string, opts?: { readonly recursive?: boolean }): Result<void, IoError>;
  rename(from: string, to: string): Result<void, IoError>;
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

export interface Clock extends Capability {
  nowMs(): number;
  sleep(ms: number): Promise<void>;
}

export interface Random extends Capability {
  nextF64(): number;
  nextU32(): number;
  fillBytes(dst: Uint8Array): void;
}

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

export interface HttpClient extends Capability {
  readonly __triadHttpClient: true;
  fetch(req: string | HttpRequest): Promise<Result<HttpResponse, IoError>>;
}

export interface Net extends HttpClient {
  readonly __triadNet: true;
  serve(opts: ServeOptions, handler: HttpHandler): Promise<Result<HttpServer, IoError>>;
}

export interface UrlParts {
  readonly scheme: string;
  readonly host: string;
  readonly port?: number;
  readonly path: string;
  readonly query?: string;
  readonly fragment?: string;
}

export interface UrlError {
  readonly message: string;
  readonly input: string;
}
