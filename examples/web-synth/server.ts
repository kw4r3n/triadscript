import { Result, type HostCaps } from "@kw4r3n/triad-core";
import { createNodeStd } from "@kw4r3n/triad-std/node";
import { createSynthAppHandler } from "./shared.ts";

interface ServerCliArgs {
  readonly staticDir: string;
  readonly host: string;
  readonly port: number;
  readonly coiHeaders: boolean;
}

function parsePort(raw: string): Result<number, string> {
  if (raw.length === 0 || !/^[0-9]+$/.test(raw)) {
    return Result.err(`invalid --port '${raw}'`);
  }
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0 || n > 65535) {
    return Result.err(`port out of range: ${raw}`);
  }
  return Result.ok(n);
}

function parseServerArgs(args: readonly string[]): Result<ServerCliArgs, string> {
  let staticDir = "";
  let host = "127.0.0.1";
  let port = 0;
  let coiHeaders = true;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    if (arg === "--dir") {
      const next = args[i + 1];
      if (next === undefined || next.length === 0) {
        return Result.err("missing value for --dir");
      }
      staticDir = next;
      i += 1;
    } else if (arg.startsWith("--dir=")) {
      const val = arg.slice(6);
      if (val.length === 0) {
        return Result.err("missing value for --dir");
      }
      staticDir = val;
    } else if (arg === "--port") {
      const next = args[i + 1];
      if (next === undefined) {
        return Result.err("missing value for --port");
      }
      const pRes = parsePort(next);
      if (pRes.kind === "err") return pRes;
      port = pRes.value;
      i += 1;
    } else if (arg.startsWith("--port=")) {
      const pRes = parsePort(arg.slice(7));
      if (pRes.kind === "err") return pRes;
      port = pRes.value;
    } else if (arg === "--host") {
      const next = args[i + 1];
      if (next === undefined || next.length === 0) {
        return Result.err("missing value for --host");
      }
      host = next;
      i += 1;
    } else if (arg.startsWith("--host=")) {
      const val = arg.slice(7);
      if (val.length === 0) {
        return Result.err("missing value for --host");
      }
      host = val;
    } else if (arg === "--coi") {
      coiHeaders = true;
    } else if (arg === "--no-coi") {
      coiHeaders = false;
    } else {
      return Result.err(`unknown argument '${arg}'`);
    }
  }

  if (staticDir.length === 0) {
    return Result.err("missing required --dir <staticDir>");
  }
  return Result.ok({ staticDir, host, port, coiHeaders });
}

export async function main(host: HostCaps): Promise<number> {
  const std = createNodeStd(host);
  const parsed = parseServerArgs(std.proc.args());
  if (parsed.kind === "err") {
    std.log.error(
      `web-synth server: ${parsed.error} (usage: --dir <staticDir> [--port <port>] [--host <host>] [--coi|--no-coi])`,
    );
    return 2;
  }

  const cfg = parsed.value;
  const dirStat = std.fs.stat(cfg.staticDir);
  if (dirStat.kind === "err" || dirStat.value.kind !== "dir") {
    std.log.error(`web-synth server: static directory not found: ${cfg.staticDir}`);
    return 1;
  }

  const handler = createSynthAppHandler({
    fs: std.fs,
    staticDir: cfg.staticDir,
    coiHeaders: cfg.coiHeaders,
  });

  const serveRes = await std.net.serve({ host: cfg.host, port: cfg.port }, handler);
  if (serveRes.kind === "err") {
    std.log.error(`web-synth server: listen failed [${serveRes.error.code}] ${serveRes.error.message}`);
    return 1;
  }

  await using server = serveRes.value;
  std.log.info(`READY ${server.url}`);
  await new Promise<void>(() => {});
  return 0;
}
