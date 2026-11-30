# TriadScript

**TriadScript**（CLI: `triad` / 拡張子: `.ts`）は、TypeScript の事前学習資産とエコシステム（npm・C ライブラリ）に乗りつつ、**3 層構造（Triad: `managed` / `strict` / `rt`）**・**明示的権限渡し**・**契約と検証（`requires` / `ensures` / `forAll` / `mutate` / SMT `prove`）**・**ゼロ天井のネイティブ/Wasm 実行** を両立する AI ファースト言語プロジェクトです。

前身プロトタイプ `szigyr`（v1）の棚卸しと技術的再検討を経て、**標準 `tsc` / VS Code で赤波線ゼロのまま動く `.ts` 統一アーキテクチャ**として v0 から再設計・構築しています。

## 3 層構造（The Triad）

1. **`managed`（既定）**: TS 意味論を原則変えない広域の健全サブセット。型検査は TypeScript 7（`tsgo`）`Checker` に委譲し、TriadScript オーバーレイが健全性（`any` / `as` / `!` / `throw` / 可変配列・タプル変性 `E2005` / 未 `await` `Promise` `E2002`）・暗黙効果（ambient global `E5001` / 大域可変状態・トップレベル `Capability` 束縛 `E5002`）・曖昧構文（`var` / `==` / 暗黙 truthiness）を検査します。
2. **`strict`（`"use owned"`）**: 所有権・二級借用（`Ref<T>` / `Mut<T>`）・`Native & Copy` 要素による平坦レイアウトとスコープ終端の決定的 Drop を備えたネイティブ層。型付き IR を経由して **C（Node-API + C FFI）と Wasm のみ** にコンパイルします（JS エミュレーションなし）。
3. **`rt`（`"use rt"`）**: `strict` から確保・解放・権限・再帰を除いたリアルタイム安全層。型付き IR 上の SMT 証明によりトラップゼロを静的に検証します。

## 開発・CLI の実行（Stage 1–5 全完了／言語コア凍結）

現在、Stage 1（`managed` ハイブリッド検査器・可変配列/タプル変性検査・契約/テスト変換ランタイム・`triad` CLI）、Stage 2（`strict`/`rt` 型付き IR・所有権・二級借用・平坦 Drop・本番 C Node-API & フリースタンディング Wasm バックエンド・`--backend=c|wasm|both` 差動検証）、Stage 3（`Arena.mark`/`rewind`・メモリ計測/予算・C FFI `*.c.d.ts` / `headercheck` / `Resource` / `cfn` / `TriadTrapBus`・`Ring<T>` / `Spawn` / `Port<S, R>`・`rtAudioKernel`・`triad build --target=node|browser --mode=lib`）、Stage 4（`t.forAll` プロパティテスト・`triad prove` SMT 静的検証・`triad build --release [--strict] [--no-cache] [--timeout]` 検査削除・`triad mutate [--fail-on-survived]` 変異テスト＋反例探索・`triad mcp` stdio JSON-RPC 2.0 サーバー）、Stage 4.5（モジュール境界・非サンドボックス方針の剪定整理）、Stage 5A（`@kw4r3n/triad-std`・`@kw4r3n/triad-std/node`・`Fake*`・`Js.try`/`tryAsync`・`u8` 一括バイト転送・`triad build --target=node --mode=app` / `triad run`・`examples/gzlog`）、Stage 5B-1（`RtAudioBox` 解放統一・`HttpClient`/`Net`/`FakeNet`/`Url`・`@kw4r3n/triad-std/browser`・`@kw4r3n/triad-std/detmath` + 外部 `.ts` パッケージ汎用 1-TU 取込・`triad build --target=browser --mode=app`・`@kw4r3n/triad-audio` / `@kw4r3n/triad-audio/web`・`examples/web-synth`）、Stage 5C-1（`462aba9`: `strict`/`rt` `Option` の `T | undefined` 一本化・任意 `readonly` 文字列リテラル判別子の `taggedUnion`）、Stage 5B-2（`ccb3bd9`: 共有 SDL3 ネイティブ基盤 `@kw4r3n/triad-sdl`・`@kw4r3n/triad-audio/sdl`・`@kw4r3n/triad-display` [Web Canvas / SDL3 / `FakeDisplay`]・`examples/synth-pad`）、および Stage 5C-2（`5a0d6fc` / `76a28b4` / `27fb76e`: 未使用 `Result<T, E>` 診断 `E2015`、ホットパス最適化、`pnpm bench:workloads` で C `--release` `0.92x`–`1.43x`・Wasm `--release` `1.00x`–`1.24x` 対 `rust-same` / Wasm `alloc_small` `56.00 ns` 実測、および `FixedArray`/`SmallVec` 含む先送り機能群の公式見送り確定による言語コア凍結 — [bench/workloads/README.md](bench/workloads/README.md)）まで **Stage 1–5 がすべて完了** しています（詳細は [docs/STAGE5-DESIGN.md](docs/STAGE5-DESIGN.md)）。

```bash
pnpm install
pnpm run typecheck:sample   # 無改造の標準 tsc でサンプル .ts がエラー 0 で通ることを確認
pnpm run typecheck          # ワークスペース全体の tsc 検査
pnpm test                   # Vitest 検証スイート
pnpm bench:workloads        # 非 CI 回帰ベンチマーク（C / Wasm / --release / Rust 比較、簡易版: node bench/workloads/run.ts --quick）

# triad CLI（init / check / test / build / run / prove / mutate / query / explain / mcp）
pnpm run triad -- init my-app
pnpm run triad -- check packages/compiler/test/fixtures/sample/good.ts
pnpm run triad -- check --json --fix <file.ts>
pnpm run triad -- test --backend=both --all --json <file.ts>
pnpm run triad -- prove --strict --json <file.ts>
pnpm run triad -- mutate --fail-on-survived --json <file.ts>
pnpm run triad -- build --target=node --mode=lib --release --strict -o dist <file.ts>
pnpm run triad -- build --target=node --mode=app --release --strict -o dist-app examples/gzlog/main.ts
pnpm run triad -- build --target=browser --mode=app --release --strict -o dist-web examples/web-synth/web-main.ts
pnpm run triad -- build --target=node --mode=app --release -o dist-synth-desktop examples/synth-pad/desktop-main.ts
pnpm run triad -- build --target=browser --mode=app --release -o dist-synth-web examples/synth-pad/web-main.ts
pnpm run triad -- prove --strict examples/synth-pad/dsp.ts
pnpm run triad -- test --backend=both examples/synth-pad/test.ts
pnpm run triad -- run examples/gzlog/main.ts -- <args...>
pnpm run triad -- run examples/synth-pad/desktop-main.ts -- --frames=60
pnpm run triad -- query --json packages/compiler/test/fixtures/sample/good.ts
pnpm run triad -- explain E2002
pnpm run triad -- explain E2015
pnpm run triad -- mcp
```

## 外部プロジェクトからの利用 & パッケージ公開（GitHub Packages / npm）

### 外部プロジェクトでのセットアップ

1. GitHub Packages は public パッケージの取得にも認証が必要なため、`~/.npmrc` に `read:packages` 権限付きの PAT とレジストリ設定を記載します（トークンをプロジェクトの `.npmrc` へコミットしないこと。将来 npmjs へ移行した後はこれらを削除するだけです）。

```ini
@kw4r3n:registry=https://npm.pkg.github.com
//npm.pkg.github.com/:_authToken=<GitHub PAT (read:packages)>
```

2. パッケージをインストールし、`triad init` で `tsconfig.json` / `main.ts` / `package.json`（任意で `--mcp` で `.mcp.json`）を生成します。

```bash
pnpm add @kw4r3n/triad-core @kw4r3n/triad-std
pnpm add -D @kw4r3n/triad-compiler typescript
# pnpm v10+ で esbuild のビルドスクリプト確認が出た場合は `pnpm approve-builds`（または pnpm-workspace.yaml の allowBuilds.esbuild: true）
# 注: `triad init` は既存の package.json / .npmrc をスキップします。`pnpm add` 後に scripts 等も初期化したい場合は `--force` を付けて実行してください
pnpm exec triad init --mcp
pnpm run typecheck
pnpm run check
pnpm run test
pnpm run run
pnpm run build
```

生成される `tsconfig.json` は `"extends": "@kw4r3n/triad-core/tsconfig.json"` のみを参照するため、ローカル固有の絶対パスに依存しません。

### このリポジトリからの公開手順

```bash
pnpm run build
pnpm -r publish --access public   # publishConfig.registry=https://npm.pkg.github.com へ公開
```

将来 npmjs に公開先を切り替える場合は、各 `packages/*/package.json` の `publishConfig.registry` を `https://registry.npmjs.org` に変更（または削除）して同様に `pnpm run build && pnpm -r publish --access public` を実行します。

## ドキュメント

- [docs/LANGUAGE.md](docs/LANGUAGE.md) — **人間向け言語機能ガイド**（3 層構造・所有権・リアルタイム実行・権限・契約/証明/変異テスト・C FFI の概要と実例）
- [docs/AI-GUIDE.md](docs/AI-GUIDE.md) — **AI エージェント向け記述・検証ガイド**（`tsconfig.json` 要件、禁止構文、型/API チートシート、`triad` CLI / `triad mcp` 検証フロー）
- [docs/DESIGN-v0.md](docs/DESIGN-v0.md) — `szigyr` v1 の棚卸し総括、TriadScript v0 の設計方針・アーキテクチャ・資産移植台帳・ロードマップ
- [docs/REFACTOR-PLAN.md](docs/REFACTOR-PLAN.md) — Stage 4.5 剪定・バグ修正・構造統合計画（完了済み）
- [docs/STAGE5-DESIGN.md](docs/STAGE5-DESIGN.md) — Stage 5（`@kw4r3n/triad-std`・`triad run` / `--mode=app`・`@kw4r3n/triad-audio` / `@kw4r3n/triad-display` / `@kw4r3n/triad-sdl`・`szigyr` 遺産棚卸し）詳細設計
- [docs/REALWORLD-REPORT-MICRODAW.md](docs/REALWORLD-REPORT-MICRODAW.md) — 実運用テスト報告（外部プロジェクトから Microdaw を書き直した際の導入・3 層・SMT・SDL3 GUI・CLAP の検証記録）
- [AGENTS.md](AGENTS.md) — コンパイラ開発時の不変ガードレールと設計原則
