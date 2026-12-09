// TriadScript CLI `init` scaffolding and `preview` static COOP/COEP server helpers.
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, extname, join, resolve, sep } from "node:path";
import { safeRealpath } from "./build-cache.ts";

export const CLI_NAME = "triad";
export const USAGE = `usage: ${CLI_NAME} <init|check|test|build|run|preview|prove|mutate|query|explain|mcp> [--version|-V] [--json] [--fix] [--all] [--filter=<pat>] [--backend=c|wasm|both] [--target=node|browser|native] [--mode=lib|app] [--release] [--strict] [--no-cache] [--fail-on-survived] [--timeout=<ms>] [--mcp] [--force] [--port=<n>] [--host=<addr>] [-o <dir>] <file...|code...|dir> [-- app-args...]`;

export function readCompilerVersion(): string {
  try {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
      version?: unknown;
    };
    if (typeof pkg.version === "string" && pkg.version.length > 0) return pkg.version;
  } catch {
    // ignore missing package.json
  }
  return "0.20261209.1";
}

function sanitizePackageName(raw: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[._-]+|-+$/g, "");
  return cleaned || "triad-app";
}

export type PackageManager = "npm" | "pnpm" | "yarn" | "bun";

const SUPPORTED_PACKAGE_MANAGERS = new Set<string>(["npm", "pnpm", "yarn", "bun"]);

/** Detects the project's package manager from `packageManager`, local lockfiles, or `npm_config_user_agent`. */
export function detectPackageManager(
  targetDir: string,
  env: NodeJS.ProcessEnv = process.env,
): PackageManager {
  const pkgJsonPath = join(targetDir, "package.json");
  if (existsSync(pkgJsonPath)) {
    try {
      const parsed = JSON.parse(readFileSync(pkgJsonPath, "utf8")) as { packageManager?: unknown };
      if (typeof parsed.packageManager === "string") {
        const name = parsed.packageManager.trim().split("@")[0]?.toLowerCase() ?? "";
        if (SUPPORTED_PACKAGE_MANAGERS.has(name)) {
          return name as PackageManager;
        }
      }
    } catch {
      // ignore malformed package.json
    }
  }

  if (existsSync(join(targetDir, "pnpm-lock.yaml"))) return "pnpm";
  if (existsSync(join(targetDir, "yarn.lock"))) return "yarn";
  if (existsSync(join(targetDir, "bun.lock")) || existsSync(join(targetDir, "bun.lockb"))) return "bun";
  if (existsSync(join(targetDir, "package-lock.json")) || existsSync(join(targetDir, "npm-shrinkwrap.json"))) {
    return "npm";
  }

  const ua = env.npm_config_user_agent?.trim().toLowerCase() ?? "";
  if (ua.startsWith("pnpm/")) return "pnpm";
  if (ua.startsWith("yarn/")) return "yarn";
  if (ua.startsWith("bun/")) return "bun";
  if (ua.startsWith("npm/")) return "npm";

  return "npm";
}

function getMcpServerCommand(pm: PackageManager): { readonly command: string; readonly args: readonly string[] } {
  if (pm === "pnpm") return { command: "pnpm", args: ["exec", "triad", "mcp"] };
  if (pm === "bun") return { command: "bun", args: ["x", "triad", "mcp"] };
  // `npx --no --` avoids Yarn v1's stdout banner (which corrupts stdio JSON-RPC) and works on npm & Yarn node-modules.
  return { command: "npx", args: ["--no", "--", "triad", "mcp"] };
}

export function runInitCommand(opts: {
  readonly targetDir: string;
  readonly mcp: boolean;
  readonly force: boolean;
}): { readonly created: readonly string[]; readonly skipped: readonly string[]; readonly pm: PackageManager } {
  const { targetDir, mcp, force } = opts;
  const pm = detectPackageManager(targetDir);
  mkdirSync(targetDir, { recursive: true });
  const version = readCompilerVersion();
  const pkgName = sanitizePackageName(basename(targetDir));
  const files: ReadonlyArray<readonly [string, string]> = [
    [
      "tsconfig.json",
      `${JSON.stringify(
        {
          extends: "@kw4r3n/triad-core/tsconfig.json",
          include: ["./**/*.ts", "./**/*.c.d.ts"],
          exclude: ["node_modules", "dist", "dist-*", ".triad-cache"],
        },
        null,
        2,
      )}\n`,
    ],
    [
      "main.ts",
      `import {
  f32,
  invariant,
  requires,
  test,
  usize,
  Vec,
  type Alloc,
  type HostCaps,
  type Ref,
  type Slice,
  type Test,
} from "@kw4r3n/triad-core";
import { createNodeStd } from "@kw4r3n/triad-std/node";

function sumSlice(xs: Ref<Slice<f32>>): f32 {
  "use rt";
  let acc: f32 = 0;
  for (let i: usize = 0; i < xs.length; i += 1) {
    invariant(i <= xs.length);
    acc = acc + xs.get(i);
  }
  return acc;
}

function computeTotal(alloc: Alloc, n: usize): f32 {
  "use owned";
  requires(n <= usize(10000));
  const buf = Vec.create<f32>(alloc, n);
  for (let i: usize = 0; i < n; i += 1) {
    invariant(i <= n);
    buf.push(f32(i + 1));
  }
  return sumSlice(buf);
}

export function main(host: HostCaps): number {
  const std = createNodeStd(host);
  const total = computeTotal(host.alloc, usize(10));
  std.log.info(\`total=\${total}\`);
  return 0;
}

test("computeTotal sums 1..10", (t: Test) => {
  t.eq(computeTotal(t.alloc(), usize(10)), 55);
});
`,
    ],
    [
      "package.json",
      `${JSON.stringify(
        {
          name: pkgName,
          private: true,
          type: "module",
          scripts: {
            check: "triad check main.ts",
            test: "triad test --backend=both main.ts",
            run: "triad run main.ts",
            build: "triad build --target=node --mode=app --release --strict -o dist main.ts",
            typecheck: "tsc --noEmit",
          },
          dependencies: {
            "@kw4r3n/triad-core": `^${version}`,
            "@kw4r3n/triad-std": `^${version}`,
          },
          devDependencies: {
            "@kw4r3n/triad-compiler": `^${version}`,
            typescript: "7.0.2",
          },
        },
        null,
        2,
      )}\n`,
    ],
    [".npmrc", "@kw4r3n:registry=https://npm.pkg.github.com\n"],
    ...(mcp
      ? [
          [
            ".mcp.json",
            `${JSON.stringify(
              {
                mcpServers: {
                  triad: getMcpServerCommand(pm),
                },
              },
              null,
              2,
            )}\n`,
          ] as const,
        ]
      : []),
  ];

  const created: string[] = [];
  const skipped: string[] = [];
  for (const [name, content] of files) {
    const dest = join(targetDir, name);
    if (!force && existsSync(dest)) {
      skipped.push(name);
      continue;
    }
    writeFileSync(dest, content, "utf8");
    created.push(name);
  }
  return { created, skipped, pm };
}

export class CliError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CliError";
  }
}

const PREVIEW_MIME: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".wasm": "application/wasm",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".map": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
};

export interface PreviewServerHandle {
  readonly url: string;
  readonly host: string;
  readonly port: number;
  readonly dir: string;
  readonly close: () => Promise<void>;
}

/**
 * Starts a local HTTP static file server with COOP/COEP headers (`Cross-Origin-Opener-Policy: same-origin`
 * and `Cross-Origin-Embedder-Policy: require-corp`) required by `SharedArrayBuffer` / `AudioWorklet` browser builds.
 */
export async function startPreviewServer(opts: {
  readonly dir: string;
  readonly host?: string;
  readonly port?: number;
}): Promise<PreviewServerHandle> {
  const host = (opts.host ?? "127.0.0.1").trim();
  if (!host) {
    throw new CliError(`preview: --host requires a non-empty address\n${USAGE}`);
  }
  const port = opts.port ?? 4173;
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new CliError(`preview: --port must be an integer in 0..65535, got '${opts.port}'\n${USAGE}`);
  }
  let dirSt;
  try {
    dirSt = statSync(opts.dir);
  } catch {
    throw new CliError(`preview: directory not found '${opts.dir}'\n${USAGE}`);
  }
  if (!dirSt.isDirectory()) {
    throw new CliError(`preview: path is not a directory '${opts.dir}'\n${USAGE}`);
  }
  const rootReal = safeRealpath(opts.dir);
  const rootPrefix = rootReal.endsWith(sep) ? rootReal : rootReal + sep;
  const isInsideRoot = (p: string): boolean => p === rootReal || p.startsWith(rootPrefix);

  const http = await import("node:http");
  const server = http.createServer((req, res) => {
    res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
    res.setHeader("Cross-Origin-Embedder-Policy", "require-corp");
    res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
    res.setHeader("Cache-Control", "no-cache");

    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Method Not Allowed");
      return;
    }

    const rawUrl = req.url || "/";
    const qIdx = rawUrl.indexOf("?");
    const rawPath = qIdx >= 0 ? rawUrl.slice(0, qIdx) : rawUrl;
    let decoded: string;
    try {
      decoded = decodeURIComponent(rawPath);
    } catch {
      res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Bad Request");
      return;
    }
    if (decoded.includes("\0")) {
      res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Bad Request");
      return;
    }
    const normalized = decoded.replace(/\\/g, "/");
    let rel = normalized.replace(/^\/+/, "");
    if (rel === "" || rel.endsWith("/")) rel += "index.html";

    let candidate = resolve(rootReal, rel);
    if (!isInsideRoot(candidate)) {
      res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Forbidden");
      return;
    }
    try {
      if (statSync(candidate).isDirectory()) {
        candidate = join(candidate, "index.html");
      }
    } catch {
      // Missing path handled below.
    }
    if (!isInsideRoot(candidate)) {
      res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Forbidden");
      return;
    }

    let fileSt;
    try {
      fileSt = statSync(candidate);
    } catch {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not Found");
      return;
    }
    if (!fileSt.isFile()) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not Found");
      return;
    }
    const realTarget = safeRealpath(candidate);
    if (!isInsideRoot(realTarget)) {
      res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Forbidden");
      return;
    }

    let body: Buffer;
    try {
      body = readFileSync(realTarget);
    } catch {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not Found");
      return;
    }
    const mime = PREVIEW_MIME[extname(realTarget).toLowerCase()] ?? "application/octet-stream";
    res.writeHead(200, {
      "Content-Type": mime,
      "Content-Length": String(body.byteLength),
    });
    if (req.method === "HEAD") res.end();
    else res.end(body);
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    const onError = (e: Error): void => {
      server.off("listening", onListening);
      rejectListen(new CliError(`preview: failed to listen on ${host}:${port}: ${e.message}`));
    };
    const onListening = (): void => {
      server.off("error", onError);
      resolveListen();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, host);
  });

  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : port;
  const urlHost = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  return {
    url: `http://${urlHost}:${actualPort}/`,
    host,
    port: actualPort,
    dir: rootReal,
    close: () =>
      new Promise<void>((resolveClose, rejectClose) => {
        server.close((err) => (err ? rejectClose(err) : resolveClose()));
        server.closeAllConnections?.();
      }),
  };
}
