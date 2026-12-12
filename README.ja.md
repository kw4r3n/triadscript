# TriadScript

[English](README.md) | 日本語

**TriadScript**（CLI: `triad` / 拡張子: `.ts`）は、TypeScript の互換性とエコシステムをそのまま活かしながら、**3 層構造（`managed` / `strict` / `rt`）**、**明示的な権限渡し**、**統合された検証機能（契約・プロパティテスト・Z3 SMT 静的証明・変異テスト）**、および **ネイティブ C（Node-API / スタンドアロンネイティブ）/ フリースタンディング WebAssembly コンパイル** を統合した言語・ツールチェーンです。無改造の `tsc` や VS Code で赤波線ゼロのまま開発できます。

## クイックサンプル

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

## 3 層構造（The Triad）

| 層 | ディレクティブ | 実行ターゲット | メモリモデル | 呼び出せる層 | 主な用途 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **`managed`**（既定） | *(なし)* | JS（Node / Browser） | JS GC（外部資源は `using`） | `managed`, `strict`, `rt` | アプリ本体、CLI、HTTP、UI、テスト、npm 連携 |
| **`strict`** | `"use owned"` | C（Node-API / スタンドアロンネイティブ） / Wasm | ネイティブ確保＋所有権、二級借用（`Ref<T>`/`Mut<T>`）、スコープ終端の決定的 Drop | `strict`, `rt` | ホットパス、データ構造、パーサ、C FFI（`"use unsafe"`、C バックエンド専用） |
| **`rt`** | `"use rt"` | C / Wasm（`AudioWorklet` 等） | 確保・解放ゼロ（借用と値のみ）；再帰・権限不可 | `rt` のみ | リアルタイム音声 DSP、ロックフリーカーネル（SMT でトラップゼロ証明） |

## 主な特徴

- **標準 `.ts` 完全互換**: TypeScript 7（`tsc --noEmit` / VS Code）でそのまま型検査可能。C FFI のアンビエント宣言は `*.c.d.ts` に分離します。
- **健全な `managed` サブセット**: `var`、`==`/`!=`、`any`、`as`/`<T>` キャスト（`as const` 除く）、`!`、`throw`/`try`/`catch`（代わりに `Result<T, E>` を使用）、暗黙の truthiness、未 `await` の `Promise` 文、可変配列・タプルの共変バグ、および未使用 `Result<T, E>`（`E2015`）を静的に拒否します。
- **明示的な権限渡し**: ambient グローバル（`console`、`process`、`fetch`、`Date`、`Math.random` 等、`E5001`）やトップレベル可変状態（`E5002`）を禁止し、`HostCaps` / `Capability` / `@kw4r3n/triad-std` を明示的に注入します（決定論的テスト向けの `Fake*` ダブルを提供）。
- **統合検証ツールチェーン**: `requires`/`ensures`/`invariant` 契約、`t.forAll` プロパティテスト、C / Wasm 差動テスト（`--backend=both`）、Z3 による SMT 静的証明（`triad prove`）と `--release [--strict]` 時の実行時検査削除、変異テスト（`triad mutate`）、および AI エージェント向け MCP サーバー（`triad mcp`）を標準搭載しています。

## パフォーマンス

Linux x86_64 環境にて、非数値ワークロード 5 種（`t1`–`t5`）および確保・境界マイクロベンチマークを、同一レイアウトの Rust（`rust-same`）および標準ライブラリ風の Rust（`rust-idiom`）と比較計測したベースライン結果です。

- **`triad C --release`**: `rust-same` 比 `0.92x–1.15x`（`t1`–`t5` すべてで `rust-idiom` より高速）
- **`triad Wasm --release`**: `rust-same` 比 `0.96x–1.26x`（`t1`–`t4` では `rust-idiom` より高速）
- **マイクロベンチマーク**: `push_grow` `0.75 ns`（C `--release`、Rust の `0.86 ns` より高速）、`alloc_small` `12.0 ns`（C `--release`） / `45.0 ns`（Wasm `--release`）、`call_scalar` `24.0 ns`（C `--release`） / `16.0 ns`（Wasm `--release`）、`call_slice_small` `130.0 ns`（C `--release`） / `38.0 ns`（Wasm `--release`）

測定条件・環境・全ベンチマーク結果は [bench/workloads/README.md](bench/workloads/README.md) を参照してください。

## はじめに（セットアップ）

### 前提環境

- **Node.js `>= 24`**（パッケージマネージャは `npm` / `pnpm` / `yarn`（`nodeLinker: node-modules`） / `bun` に対応。実行ランタイムには Node.js `>= 24` が必要で、Yarn PnP は非対応）
- **ネイティブ C バックエンド / `--target=native` / `@kw4r3n/triad-sdl`**: **Linux**（`cc`: GCC / Clang 等）、**macOS**（Apple Clang / Homebrew LLVM）、または **Windows**（MSYS2 UCRT64 または llvm-mingw の `clang` + `lld` + `llvm-dlltool`）
- **Wasm バックエンド**: `clang`（`--target=wasm32`）および `wasm-ld`
- **サンプル用の任意ライブラリ**: `zlib`（`examples/gzlog`）、`SDL3`（`examples/synth-pad` デスクトップ版）

### GitHub Packages からのインストール

GitHub Packages は public パッケージの取得にも認証が必要です。`npm` / `pnpm` / `bun` / Yarn Classic では、`read:packages` 権限付きの Personal Access Token を `~/.npmrc` に設定してください（トークンをプロジェクト内の `.npmrc` へコミットしないでください）。

```ini
@kw4r3n:registry=https://npm.pkg.github.com
//npm.pkg.github.com/:_authToken=<GitHub PAT (read:packages)>
```

> **Yarn Berry (v2+)**: Yarn Berry は `.npmrc` を参照しないため、`.yarnrc.yml` に `nodeLinker: node-modules` と `npmScopes.kw4r3n` を設定してください:
> ```yaml
> nodeLinker: node-modules
> npmScopes:
>   kw4r3n:
>     npmRegistryServer: "https://npm.pkg.github.com"
>     npmAlwaysAuth: true
>     npmAuthToken: "${GITHUB_TOKEN}"
> ```

パッケージをインストールし、プロジェクトを初期化します（`triad init --mcp` は `package.json#packageManager`・ロックファイル・`npm_config_user_agent` からパッケージマネージャを自動検出し、未検出時は `npm` として生成します）。

**npm**（既定）:
```bash
npm install @kw4r3n/triad-core @kw4r3n/triad-std
npm install -D @kw4r3n/triad-compiler typescript
# `npm install` 後に package.json の scripts 等も初期化する場合は `--force` を付与
npx --no -- triad init --mcp --force
npm run typecheck
npm run check
npm run test
npm run run
npm run build
```

**pnpm / yarn / bun**:
```bash
# pnpm（pnpm v10+ で esbuild のビルドスクリプト確認が出た場合は `pnpm approve-builds` を実行）
pnpm add @kw4r3n/triad-core @kw4r3n/triad-std && pnpm add -D @kw4r3n/triad-compiler typescript
pnpm exec triad init --mcp --force && pnpm run typecheck && pnpm run check && pnpm run test && pnpm run build

# yarn（nodeLinker: node-modules 構成。`yarn run test` / `yarn run check` を使用）
yarn add @kw4r3n/triad-core @kw4r3n/triad-std && yarn add -D @kw4r3n/triad-compiler typescript
npx --no -- triad init --mcp --force && yarn run typecheck && yarn run check && yarn run test && yarn run build

# bun（パッケージマネージャとして利用する場合。`bun test` ではなく `bun run test` を使用）
bun add @kw4r3n/triad-core @kw4r3n/triad-std && bun add -D @kw4r3n/triad-compiler typescript
bun x triad init --mcp --force && bun run typecheck && bun run check && bun run test && bun run build
```

生成される `tsconfig.json` は `@kw4r3n/triad-core/tsconfig.json` を継承するため、ローカル固有の絶対パスに依存しません。

## CLI リファレンス

コンパイラバージョンの確認は `triad --version`（`-V`、`--json` 対応）を実行してください。主なサブコマンドは以下の通りです。

| コマンド | 用途 | 主なフラグ |
| :--- | :--- | :--- |
| `triad init [dir]` | `tsconfig.json` / `main.ts` / `package.json` / `.npmrc` / `.mcp.json`（`--mcp` 指定時）を生成 | `--mcp`, `--force`, `--json` |
| `triad check <files...>` | `tsgo` + TriadScript オーバーレイ + `strict`/`rt` 検査を実行 | `--json`, `--fix` |
| `triad test <files...>` | `test(...)` ブロックと `t.forAll` プロパティテストを実行 | `--backend=c\|wasm\|both`, `--all`, `--filter=<pat>`, `--json` |
| `triad run <file.ts> [-- args...]` | Node またはスタンドアロンネイティブアプリをコンパイルして即座に実行 | `--target=node\|native`, `--backend=c\|wasm`, `--release`, `--strict`, `--no-cache`, `--timeout=<ms>`, `--json`, `-- <app-args...>` |
| `triad build <file.ts>` | ライブラリ、アプリバンドル、またはスタンドアロンネイティブ実行ファイルをビルド | `--target=node\|browser\|native`, `--mode=lib\|app`, `--backend=c\|wasm`, `--release`, `--strict`, `--no-cache`, `--timeout=<ms>`, `--json`, `-o <dir>` |
| `triad preview [dir]` | `SharedArrayBuffer` / `AudioWorklet` 向けの COOP/COEP ヘッダ付き静的サーバーを起動 | `--port=<n>`（`-p`）, `--host=<addr>`, `--json` |
| `triad prove <files...>` | Z3 により `requires`/`ensures`/`invariant` とトラップゼロを静的証明 | `--strict`, `--all`, `--no-cache`, `--timeout=<ms>`, `--json` |
| `triad mutate <files...>` | `strict`/`rt` および `managed` 関数に対する変異テストと反例探索を実行 | `--all`, `--exclude=<path>`, `--fail-on-survived`, `--no-cache`, `--timeout=<ms>`, `--json` |
| `triad query <files...>` | シンボルの型・層・権限・決定性メタデータを照会 | `--json` |
| `triad explain <CODE...>` | `E*` 診断コードや `T*` 実行時トラップの詳細を表示 | `--json` |
| `triad mcp` | AI エージェント向け stdio JSON-RPC 2.0 MCP サーバーを起動 | — |

## パッケージ構成

| パッケージ | ディレクトリ | 役割 |
| :--- | :--- | :--- |
| `@kw4r3n/triad-core` | [`packages/core`](packages/core) | コア型（`Ref`, `Mut`, `Vec`, `Slice`, `Pool`, `Arena`, `Ring`, `Result`, `Capability`）、`bytes()`、`satI8..satI64`、`satU8..satU64`、`satUsize`、数値変換、契約、`tsconfig.json` |
| `@kw4r3n/triad-compiler` | [`packages/compiler`](packages/compiler) | `triad` CLI、`tsgo` + `strict`/`rt` ハイブリッド検査器、型付き IR、C/Wasm/スタンドアロンネイティブコード生成、Z3 `prove`、`mutate`、`mcp` |
| `@kw4r3n/triad-std` | [`packages/std`](packages/std) | 明示権限ベース標準ライブラリ（`Fs`, `Net`/`HttpClient`, `Proc`, `Clock`, `Random`, `Log`, `Hash`, `Compress`, `Url`, `Json`, `Utf8`）、`node`/`browser`/`detmath`/`native` アダプタ、`Fake*` ダブル |
| `@kw4r3n/triad-audio` | [`packages/audio`](packages/audio) | 音声出力権限と `AudioWorklet`（`/web`） / SDL3（`/sdl`） / `FakeAudio` アダプタ |
| `@kw4r3n/triad-display` | [`packages/display`](packages/display) | 2D 表示権限と Web Canvas（`/web`） / SDL3（`/sdl`） / `FakeDisplay` アダプタ |
| `@kw4r3n/triad-sdl` | [`packages/sdl`](packages/sdl) | Linux / macOS / Windows 対応の SDL3 Node-API アドオン（`@kw4r3n/triad-sdl`）とスタンドアロンネイティブバインディング（`@kw4r3n/triad-sdl/native`） |

## サンプルアプリケーション

- [`examples/gzlog`](examples/gzlog) — C FFI（`zlib.c.d.ts`）と `strict` ネイティブバッファを使った CLI ログ圧縮ツール:
  ```bash
  pnpm run triad -- run examples/gzlog/main.ts -- <args...>
  ```
- [`examples/web-synth`](examples/web-synth) — `"use rt"` Wasm `AudioWorklet` DSP カーネルを動かすブラウザ向けリアルタイムシンセサイザー:
  ```bash
  pnpm run triad -- build --target=browser --mode=app --release --strict -o dist-web examples/web-synth/web-main.ts
  pnpm run triad -- run examples/web-synth/server.ts -- --dir dist-web --port 4173
  ```
- [`examples/synth-pad`](examples/synth-pad) — 単一の `"use rt"` DSP コアを共有する SDL3 デスクトップ＆ブラウザ両対応シンセパッド:
  ```bash
  pnpm run triad -- prove --strict examples/synth-pad/dsp.ts
  pnpm run triad -- test --backend=both examples/synth-pad/test.ts
  pnpm run triad -- run examples/synth-pad/desktop-main.ts -- --frames=60
  pnpm run triad -- build --target=browser --mode=app --release --strict -o dist-pad examples/synth-pad/web-main.ts
  pnpm run triad -- preview dist-pad
  ```

## ソースからのビルド（コントリビュータ向け）

```bash
pnpm install
pnpm run build            # ワークスペース全パッケージのビルド
pnpm run typecheck        # ワークスペース全体の tsc 検査
pnpm run typecheck:sample    # 無改造 tsc がサンプル .ts をエラー 0 で通すことを確認
pnpm run typecheck:gzlog     # 無改造 tsc が examples/gzlog をエラー 0 で通すことを確認
pnpm run typecheck:synth-pad # 無改造 tsc が examples/synth-pad をエラー 0 で通すことを確認
pnpm run typecheck:web-synth # 無改造 tsc が examples/web-synth をエラー 0 で通すことを確認
pnpm test                 # Vitest テストスイートを実行
pnpm bench:workloads      # C/Wasm/Rust 比較ベンチマーク（簡易版: node bench/workloads/run.ts --quick）
```

パッケージの GitHub Packages への公開は [`.github/workflows/publish.yml`](.github/workflows/publish.yml)（またはローカルで `pnpm run build && pnpm -r publish --no-git-checks`）で行います。

## ドキュメント

### ガイド
- [docs/LANGUAGE.md](docs/LANGUAGE.md) — 人間向け言語機能ガイド（日本語）
- [docs/AI-GUIDE.md](docs/AI-GUIDE.md) — AI エージェント向けコーディング・検証リファレンス（英語）
- [bench/workloads/README.md](bench/workloads/README.md) — ワークロード＆マイクロベンチマーク測定手順・ベースライン結果（英語）

### 設計・アーキテクチャ
- [docs/DESIGN-v0.md](docs/DESIGN-v0.md) — コア v0 アーキテクチャおよび設計方針（日本語）
- [docs/STAGE5-DESIGN.md](docs/STAGE5-DESIGN.md) — 標準ライブラリ、アプリビルド、メディアパッケージ、言語コア凍結の設計詳細（日本語）
- [docs/REALWORLD-REPORT-MICRODAW.md](docs/REALWORLD-REPORT-MICRODAW.md) — Microdaw 実戦書き直し・検証レポート（日本語）
- [AGENTS.md](AGENTS.md) — コンパイラ開発時の不変ガードレール（日本語）

## ライセンス

Apache License 2.0
