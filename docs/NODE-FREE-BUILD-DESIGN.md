# Node 不要ビルド形態（スタンドアロン実行）検討記録

> **ステータス**: 設計検討済み・実装保留（後回し）。現状は `managed` + `strict` アプリに `--target=node --mode=app` を、純 `strict` / `rt` アプリに `--target=native --mode=app` を使う。

## 1. 課題と背景

現在 `--target=native --mode=app` は `strict` / `rt` のみのコードを数百 KB の単体ネイティブ実行ファイルへコンパイルできる。一方、`managed`（文字列・`Map`・`@kw4r3n/triad-std`・npm パッケージ）を含むアプリを `--target=node --mode=app` でビルドした場合、実行環境に Node.js が必要となり、`mise` 等でユーザーローカルに導入した Node は `sudo` 実行時に `PATH` から外れる問題がある。

## 2. 守るべき設計境界（`AGENTS.md` §2）

- `managed` の自動 C / AOT コンパイルや、QuickJS 等の第 3 ランタイム埋め込みによる第 2 バックエンド新設は行わない。バックエンドは C と Wasm の 2 系統に限定する。
- I/O 高速化はコンパイラ拡張ではなく、`@kw4r3n/triad-std` の粗粒度 Capability（`Fs.walk`, `Hash`, `Compress`）と `strict` + C FFI で吸収する。

## 3. 保留中の 3 つの選択肢と検討順

### 3.1 Bun ランタイム移行評価 + Bun single-file（`bun build --compile`）

Node 不要ビルドを実装する前に、まずコンパイラ・ツールチェーン全体の Node から Bun への移行可能性を評価する。

- **評価項目**:
  - `typescript`（`tsgo` / `typescript/unstable`）および `esbuild` の Bun 上での動作・性能。
  - `process.dlopen` による生成 `.node` アドオン読み込み、GC ファイナライザ、`worker_threads`（`Spawn.isolate`）、`AsyncLocalStorage` の挙動。
  - Vitest / テストランナーおよび Linux / macOS / Windows CI 互換性。
- **利点**: ランタイム移行と単体バイナリ化（`bun build --compile`）を同じ基盤へ寄せられる。
- **懸念**: `worker_threads` や Node-API 周辺の細かな挙動差、生成物のライセンス・バイナリサイズ（約 55〜95 MB 想定）。

### 3.2 Node 26 SEA（`node --build-sea`）

Bun へ移行せず Node 26 以降（`--build-sea` 組み込み、Node 24 の `postject` 不要）を前提とする場合の単体実行ビルド候補。

- **構成**:
  - CLI は `--target=sea` または `--target=node --mode=app --standalone` のような最小フラグ。
  - `--backend=wasm` は `module.wasm` を SEA アセットに埋め込み、メモリ上で `WebAssembly.instantiate` できるため外部ファイル展開が不要。
  - `--backend=c` は生成 `native.node`（および任意の外部 `.node`）を SEA アセットに埋め込み、コンテンツハッシュ付きキャッシュディレクトリへ展開してから `process.dlopen` する設計。
- **利点**: `build-node.ts` の出力をそのまま流用でき、コンパイラ変更が小さい（150〜250 行見当）。
- **懸念**: バイナリサイズ（約 90〜110 MB）、Node 25.5+ 前提、ESM SEA と `worker_threads` の互換検証が必要。

### 3.3 `--target=native`（`strict` / `rt`）のカバー範囲拡大

`managed` ランタイムを丸ごと抱えるのではなく、`@kw4r3n/triad-std/native` の OS ユーティリティやデータ構造（`lstat` / `readDir` / `readLink`・文字列 / ハッシュヘルパ等）を段階的に充実させ、システム管理ツールや CLI を `--target=native` で直接書きやすくする路線。

- **利点**: バイナリサイズが最小（数十〜数百 KB）、起動が最速、`sudo` やクリーン OS でも追加依存ゼロで動く。
- **見送り中の理由**: 現時点の `strict` は所有付き文字列・ハッシュマップ・非同期 HTTP 等を持たないため、柔軟な設定パーサや JSON 処理は `managed` + `@kw4r3n/triad-std` 側へ寄せる方が開発効率が高い。

## 4. 当面の進め方

1. 当面は `@kw4r3n/triad-std` の粗粒度 API（`Fs.walk`, `Hash`, `Compress`）で `managed` 側のボトルネックを解消する。
2. 単体実行バイナリが必要になった段階で、最初に Bun 移行の実現性を検証し、見送りなら Node 26 SEA（§3.2）、軽量常駐・システムツール用途は `--target=native` 拡充（§3.3）の順で着手する。
