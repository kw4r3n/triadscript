import type { HostCaps } from "@kw4r3n/triad-core";
import { createNodeStd } from "@kw4r3n/triad-std/node";
import { runGzlog } from "./core.ts";
import { ZlibCodec } from "./zlib.ts";

export function main(host: HostCaps): number {
  const std = createNodeStd(host);
  if (host.ffi === undefined) {
    std.log.error("gzlog: FFI capability is required for zlib compression");
    return 1;
  }
  const codec = new ZlibCodec(host.ffi);
  return runGzlog(
    {
      fs: std.fs,
      alloc: host.alloc,
      log: std.log,
      clock: std.clock,
      codec,
    },
    std.proc.args(),
  );
}
