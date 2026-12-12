# TriadScript

English | [日本語](README.ja.md)

**TriadScript** (`triad` CLI, `.ts` files) is a TypeScript-compatible language and toolchain that combines a **3-layer execution model** (`managed` / `strict` / `rt`), **explicit capability passing**, **integrated verification** (contracts, property tests, Z3 SMT proofs, mutation testing), and **native C (Node-API / standalone native) / freestanding WebAssembly compilation**—with zero red squiggles in unmodified `tsc` and VS Code.

## At a Glance

```ts
import {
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
  std.log.info(`total=${total}`);
  return 0;
}

test("computeTotal sums 1..10", (t: Test) => {
  t.eq(computeTotal(t.alloc(), usize(10)), 55);
});
```

## The Triad (3-Layer Architecture)

| Layer | Directive | Target | Memory Model | Can Call | Typical Use Cases |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **`managed`** (default) | *(none)* | JS (Node / Browser) | JS GC (`using` for external resources) | `managed`, `strict`, `rt` | App logic, CLI, HTTP, UI, tests, npm interop |
| **`strict`** | `"use owned"` | C (Node-API / standalone native) / Wasm | Native heap + ownership, second-class borrows (`Ref<T>`/`Mut<T>`), deterministic scope-end Drop | `strict`, `rt` | Hot paths, data structures, parsers, C FFI (`"use unsafe"`, C backend only) |
| **`rt`** | `"use rt"` | C / Wasm (`AudioWorklet`, etc.) | Zero allocation / zero Drop (borrows & values only); no recursion, no capabilities | `rt` only | Real-time audio DSP, lock-free kernels (SMT-proved trap-free) |

## Key Features

- **Standard `.ts` Compatibility**: Checked by TypeScript 7 (`tsc --noEmit` / VS Code clean); C FFI ambient declarations live in `*.c.d.ts`.
- **Sound `managed` Subset**: Rejects `var`, `==`/`!=`, `any`, `as`/`<T>` casts (except `as const`), `!`, `throw`/`try`/`catch` (use `Result<T, E>`), implicit truthiness, unawaited `Promise` statements, covariant mutable array/tuple bugs, and unused `Result<T, E>` (`E2015`).
- **Explicit Capabilities**: Bans ambient globals (`console`, `process`, `fetch`, `Date`, `Math.random`, etc., `E5001`) and top-level mutable state (`E5002`); inject `HostCaps` / `Capability` / `@kw4r3n/triad-std` adapters (with `Fake*` doubles for deterministic testing).
- **Integrated Verification**: `requires`/`ensures`/`invariant` contracts, `t.forAll` property testing, differential C vs Wasm testing (`--backend=both`), Z3 SMT verification (`triad prove`) with `--release [--strict]` runtime-check elimination, mutation testing (`triad mutate`), and an MCP server (`triad mcp`) for AI agents.

## Performance

Measured on Linux x86_64 across 5 non-numeric workloads (`t1`–`t5`) and allocation micro-benchmarks against layout-matched Rust (`rust-same`) and idiomatic stdlib Rust (`rust-idiom`):

- **`triad C --release`**: `0.92x–1.15x` vs `rust-same` (faster than `rust-idiom` on `t1`–`t5`)
- **`triad Wasm --release`**: `0.96x–1.26x` vs `rust-same` (faster than `rust-idiom` on `t1`–`t4`)
- **Micro-benchmarks**: `push_grow` `0.75 ns` (C `--release`, faster than Rust `0.86 ns`), `alloc_small` `12.0 ns` (C `--release`) / `45.0 ns` (Wasm `--release`), `call_scalar` `24.0 ns` (C `--release`) / `16.0 ns` (Wasm `--release`), `call_slice_small` `130.0 ns` (C `--release`) / `38.0 ns` (Wasm `--release`)

See [bench/workloads/README.md](bench/workloads/README.md) for methodology, hardware details, and full results.

## Getting Started

### Prerequisites

- **Node.js `>= 24`** (compatible with `npm`, `pnpm`, `yarn` using `nodeLinker: node-modules`, or `bun` as package manager; Node.js `>= 24` is still required as the runtime, and Yarn PnP is not supported)
- **Native C backend, `--target=native`, & `@kw4r3n/triad-sdl`**: **Linux** (`cc` / GCC or Clang), **macOS** (Apple Clang / Homebrew LLVM), or **Windows** (`clang` + `lld` + `llvm-dlltool` via MSYS2 UCRT64 or llvm-mingw)
- **Wasm backend**: `clang` (`--target=wasm32`) and `wasm-ld`
- **Optional native libraries for examples**: `zlib` (`examples/gzlog`), `SDL3` (`examples/synth-pad` desktop)

### Install from GitHub Packages

GitHub Packages requires authentication even for public packages. For `npm`, `pnpm`, `bun`, and Yarn Classic, add your `read:packages` Personal Access Token to `~/.npmrc` (never commit tokens to a project `.npmrc`):

```ini
@kw4r3n:registry=https://npm.pkg.github.com
//npm.pkg.github.com/:_authToken=<GitHub PAT with read:packages>
```

> **Yarn Berry (v2+)**: Yarn Berry ignores `.npmrc` and requires `node_modules` linking. Configure `nodeLinker: node-modules` and `npmScopes.kw4r3n` in `.yarnrc.yml` instead:
> ```yaml
> nodeLinker: node-modules
> npmScopes:
>   kw4r3n:
>     npmRegistryServer: "https://npm.pkg.github.com"
>     npmAlwaysAuth: true
>     npmAuthToken: "${GITHUB_TOKEN}"
> ```

Install the packages and scaffold a project (`triad init --mcp` auto-detects `package.json#packageManager`, lockfiles, or `npm_config_user_agent`, defaulting to `npm`).

**npm** (default):
```bash
npm install @kw4r3n/triad-core @kw4r3n/triad-std
npm install -D @kw4r3n/triad-compiler typescript
# Pass --force if initializing package.json scripts after `npm install`
npx --no -- triad init --mcp --force
npm run typecheck
npm run check
npm run test
npm run run
npm run build
```

**pnpm / yarn / bun**:
```bash
# pnpm (on pnpm v10+, approve esbuild build scripts if prompted: `pnpm approve-builds`)
pnpm add @kw4r3n/triad-core @kw4r3n/triad-std && pnpm add -D @kw4r3n/triad-compiler typescript
pnpm exec triad init --mcp --force && pnpm run typecheck && pnpm run check && pnpm run test && pnpm run build

# yarn (nodeLinker: node-modules; use `yarn run test` / `yarn run check`)
yarn add @kw4r3n/triad-core @kw4r3n/triad-std && yarn add -D @kw4r3n/triad-compiler typescript
npx --no -- triad init --mcp --force && yarn run typecheck && yarn run check && yarn run test && yarn run build

# bun (as package manager; use `bun run test` instead of `bun test`)
bun add @kw4r3n/triad-core @kw4r3n/triad-std && bun add -D @kw4r3n/triad-compiler typescript
bun x triad init --mcp --force && bun run typecheck && bun run check && bun run test && bun run build
```

The generated `tsconfig.json` extends `@kw4r3n/triad-core/tsconfig.json` with no local path dependencies.

## CLI Reference

Run `triad --version` (`-V`, supports `--json`) to print the compiler version, or use any of the subcommands below:

| Command | Purpose | Representative Flags |
| :--- | :--- | :--- |
| `triad init [dir]` | Scaffold `tsconfig.json`, `main.ts`, `package.json`, `.npmrc`, and `.mcp.json` (with `--mcp`) | `--mcp`, `--force`, `--json` |
| `triad check <files...>` | Run `tsgo` + TriadScript overlay + `strict`/`rt` checks | `--json`, `--fix` |
| `triad test <files...>` | Run `test(...)` blocks and `t.forAll` property tests | `--backend=c\|wasm\|both`, `--all`, `--filter=<pat>`, `--json` |
| `triad run <file.ts> [-- args...]` | Compile and execute a Node or standalone native application | `--target=node\|native`, `--backend=c\|wasm`, `--release`, `--strict`, `--no-cache`, `--timeout=<ms>`, `--json`, `-- <app-args...>` |
| `triad build <file.ts>` | Build a library, app bundle, or standalone native executable | `--target=node\|browser\|native`, `--mode=lib\|app`, `--backend=c\|wasm`, `--release`, `--strict`, `--no-cache`, `--timeout=<ms>`, `--json`, `-o <dir>` |
| `triad preview [dir]` | Serve a browser build with COOP/COEP headers (`SharedArrayBuffer` / `AudioWorklet`) | `--port=<n>` (`-p`), `--host=<addr>`, `--json` |
| `triad prove <files...>` | Verify `requires`/`ensures`/`invariant` and trap-freedom via Z3 | `--strict`, `--all`, `--no-cache`, `--timeout=<ms>`, `--json` |
| `triad mutate <files...>` | Run mutation testing on `strict`/`rt` and `managed` functions | `--all`, `--exclude=<path>`, `--fail-on-survived`, `--no-cache`, `--timeout=<ms>`, `--json` |
| `triad query <files...>` | Inspect symbol types, layers, capabilities, and determinism | `--json` |
| `triad explain <CODE...>` | Explain any `E*` diagnostic or `T*` runtime trap | `--json` |
| `triad mcp` | Start the stdio JSON-RPC 2.0 MCP server for AI agents | — |

## Packages

| Package | Directory | Role |
| :--- | :--- | :--- |
| `@kw4r3n/triad-core` | [`packages/core`](packages/core) | Core types (`Ref`, `Mut`, `Vec`, `Slice`, `Pool`, `Arena`, `Ring`, `Result`, `Capability`), `bytes()`, `satI8..satI64`, `satU8..satU64`, `satUsize`, numeric helpers, contracts, `tsconfig.json` |
| `@kw4r3n/triad-compiler` | [`packages/compiler`](packages/compiler) | `triad` CLI, hybrid `tsgo` + `strict`/`rt` checker, typed IR, C/Wasm/standalone-native codegen, Z3 `prove`, `mutate`, `mcp` |
| `@kw4r3n/triad-std` | [`packages/std`](packages/std) | Explicit-capability stdlib (`Fs`, `Net`/`HttpClient`, `Proc`, `Clock`, `Random`, `Log`, `Hash`, `Compress`, `Url`, `Json`, `Utf8`), `node`/`browser`/`detmath`/`native` adapters, `Fake*` doubles |
| `@kw4r3n/triad-audio` | [`packages/audio`](packages/audio) | Audio output capability & `AudioWorklet` (`/web`) / SDL3 (`/sdl`) / `FakeAudio` adapters |
| `@kw4r3n/triad-display` | [`packages/display`](packages/display) | 2D display capability & Web Canvas (`/web`) / SDL3 (`/sdl`) / `FakeDisplay` adapters |
| `@kw4r3n/triad-sdl` | [`packages/sdl`](packages/sdl) | Shared native SDL3 Node-API addon (`@kw4r3n/triad-sdl`) and standalone native bindings (`@kw4r3n/triad-sdl/native`) for Linux, macOS, and Windows |

## Examples

- [`examples/gzlog`](examples/gzlog) — CLI log compressor using C FFI (`zlib.c.d.ts`) and `strict` native buffers:
  ```bash
  pnpm run triad -- run examples/gzlog/main.ts -- <args...>
  ```
- [`examples/web-synth`](examples/web-synth) — Browser real-time synthesizer running a `"use rt"` Wasm `AudioWorklet` DSP kernel:
  ```bash
  pnpm run triad -- build --target=browser --mode=app --release --strict -o dist-web examples/web-synth/web-main.ts
  pnpm run triad -- run examples/web-synth/server.ts -- --dir dist-web --port 4173
  ```
- [`examples/synth-pad`](examples/synth-pad) — Cross-target SDL3 desktop & browser synth pad sharing one `"use rt"` DSP core:
  ```bash
  pnpm run triad -- prove --strict examples/synth-pad/dsp.ts
  pnpm run triad -- test --backend=both examples/synth-pad/test.ts
  pnpm run triad -- run examples/synth-pad/desktop-main.ts -- --frames=60
  pnpm run triad -- build --target=browser --mode=app --release --strict -o dist-pad examples/synth-pad/web-main.ts
  pnpm run triad -- preview dist-pad
  ```

## Building from Source (Contributors)

```bash
pnpm install
pnpm run build            # Build all workspace packages
pnpm run typecheck        # Workspace-wide tsc check
pnpm run typecheck:sample    # Verify unmodified tsc passes on sample .ts fixtures
pnpm run typecheck:gzlog     # Verify unmodified tsc passes on examples/gzlog
pnpm run typecheck:synth-pad # Verify unmodified tsc passes on examples/synth-pad
pnpm run typecheck:web-synth # Verify unmodified tsc passes on examples/web-synth
pnpm test                 # Run Vitest suite
pnpm bench:workloads      # Run full C/Wasm/Rust benchmark (quick: node bench/workloads/run.ts --quick)
```

Packages are published to GitHub Packages via [`.github/workflows/publish.yml`](.github/workflows/publish.yml) (or locally with `pnpm run build && pnpm -r publish --no-git-checks`).

## Documentation

### Guides
- [docs/LANGUAGE.md](docs/LANGUAGE.md) — Human-oriented language feature guide (Japanese)
- [docs/AI-GUIDE.md](docs/AI-GUIDE.md) — AI agent coding & verification reference (English)
- [bench/workloads/README.md](bench/workloads/README.md) — Workload & micro-benchmark methodology and baseline numbers (English)

### Design & Architecture
- [docs/DESIGN-v0.md](docs/DESIGN-v0.md) — Core v0 architecture and design principles (Japanese)
- [docs/STAGE5-DESIGN.md](docs/STAGE5-DESIGN.md) — Stdlib, app builds, media packages, and core freeze design (Japanese)
- [docs/REALWORLD-REPORT-MICRODAW.md](docs/REALWORLD-REPORT-MICRODAW.md) — Real-world Microdaw rewrite & verification report (Japanese)
- [AGENTS.md](AGENTS.md) — Compiler development guardrails and invariants (Japanese)

## License

Apache License 2.0
