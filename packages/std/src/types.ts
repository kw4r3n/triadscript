import type { Capability, Result } from "@triad/core";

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
  readBytes(path: string): Result<Uint8Array, IoError>;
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
