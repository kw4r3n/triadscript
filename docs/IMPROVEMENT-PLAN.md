# TriadScript 改善計画（Post-Stage 5 / Phase 3）

作成日: 2026-12-03  
ステータス: **全 Step（Step 1〜6）完了**  
親ドキュメント: [DESIGN-v0.md](DESIGN-v0.md) / [REFACTOR-PLAN.md](REFACTOR-PLAN.md) / [AUDIT-AND-PERF-PLAN.md](AUDIT-AND-PERF-PLAN.md) / [REALWORLD-REPORT-MICRODAW.md](REALWORLD-REPORT-MICRODAW.md) / [AGENTS.md](../AGENTS.md)

---

## 0. 概要と前提

Stage 4.5 のリファクタリング、Ponytail 監査＆高速化（Phase 1–3）、クロスプラットフォーム対応（Linux / macOS / Windows）、および外部実アプリ検証（`microdaw-ts`）を経て残存している改善課題を、費用対効果と安全性の観点から 6 ステップに整理した実施計画です。

### 厳守する不変条件
- **[AGENTS.md](../AGENTS.md) §2 のアーキテクチャ境界**: 無改造 `tsc --noEmit` 互換、非サンドボックス原則、C/Wasm 実行時安全性、ドメイン I/O のコンパイラ非ハードコード。
- **`--release` 健全性（false-proved ゼロ）**: SMT 証明器の保守的フォールバック・`inexact`/`havoced`/`pathExact` の厳密運用を絶対に緩めない。
- **モジュール境界制約**: `packages/compiler/src/*.ts` 間の循環依存ゼロ、`emit-c-wasm.test.ts` の隔離ルールを維持。

### 進捗トラッカー

| Step | 内容 | 主な対象 | ステータス |
| --- | --- | --- | --- |
| **Step 1** | **SMT 証明器（`prove`）の実用性向上**（1-A: 引数のフィールド単位フレーム条件／部分 havoc、1-B: ループ `break` 時の脱出状態合流による不変条件保持） | `prove-loop.ts`, `prove-smt.ts`, `prove.ts`, `stage4-b.test.ts` | **完了** |
| **Step 2** | **`triad run` キャッシュの正確性向上と重複整理**（C FFI 環境変数・C ヘッダ／ライブラリ変更のキー反映、`native.ts` ライブラリ指紋追加、`pruneRunCacheDir` と `build-cache.ts` `pruneCacheDir` 統合） | `cli.ts`, `build-cache.ts`, `native.ts`, `stage5a-app.test.ts`, `review-runtime-build.test.ts` | **完了** |
| **Step 3** | **CI・リリース品質ゲートの強化**（Windows CI の除外方式化と 39 ファイル網羅、Linux CI の SDL3 / Playwright Chromium E2E 組み込み、`publish.yml` の公開前テストゲート追加） | `.github/workflows/ci.yml`, `.github/workflows/publish.yml`, `packages/compiler/test/*.ts` | **完了** |
| **Step 4** | **DX・外部導入の摩擦低減**（Browser ビルド向け COOP/COEP プレビューコマンド `triad preview`、`triad init` テンプレートの `src/**` 対応と既存 `package.json` 案内改善） | `cli.ts`, `cli.test.ts`, `README.md`, `README.ja.md` | **完了** |
| **Step 5** | **`@kw4r3n/triad-sdl` / `@kw4r3n/triad-display` デスクトップ UI 基本機能拡張**（`SDL_WINDOW_RESIZABLE` + `resize` イベント、クリップボード、`textInput` 等） | `packages/sdl/`, `packages/display/`, `stage5b2-*.test.ts` | **完了** |
| **Step 6** | **長期保守性（巨大ファイルの段階的責務分割）**（`wasm-runtime.ts`, `ir-lower.ts`, `emit-c-core.ts`, `core/internal.ts`, `prove-smt.ts`, `emit-c-napi.ts`） | `packages/compiler/src/`, `packages/core/src/` | **完了** |

---

## Step 1: SMT 証明器（`prove`）の実用性向上

実アプリ（特に複数の `Vec` や状態フィールドを抱える `"use rt"` カーネル）で発生しやすい `UNKNOWN` を、`--release` 健全性を損なわずに解消する。

### 1-A. `Mut<OwnedStruct<T>>` 等のフィールド単位フレーム条件（部分 havoc）
- **課題**: 関数呼び出しの `Mut<OwnedStruct<T>>` 等（`isMutatingNonSliceArg`）やループ内呼び出し（`collectModPathsFrom`）において、callee が実際に書き換えるフィールドだけを追跡せず引数ルート全体（構造体丸ごと）を havoc していた。そのため、無関係な `Vec.length` や他フィールドの仮定が失われて `UNKNOWN` が発生していた。
- **方針**:
  1. `prove-loop.ts` に callee 単位の変更サマリ解析（`FnModSummary`）とパスルート抽出・リマップ（`rootSlotPathOf`, `remapParamModPath`, `resolveCallArgModPaths`, `getCalleeMutatedParamSubpaths`）を導入する。
  2. `arena*` / `ring*` 変更・`cCall`・`ptrWrite`・`unsafe` 関数・未知関数・再帰サイクル・`placePathOf` 不能ターゲットを検出した場合は `conservativeMutParams = true` として安全側フォールバック（引数全体 havoc）を徹底する。
  3. `prove-smt.ts` の `call` 引数処理（`havocCallArgPaths`）および `checkLoop` の `collectModPathsFrom` で `fnByName` を連携させ、変更されたサブパスのみ（未登録パスは登録済み祖先または引数ルートへ安全に丸める）を havoc する。
  4. `prove.ts` の `PROVE_VERSION` を `"triad-ir-v6"` へ更新し、`getCalleeContractHash` に詳細な `getCalleeMutatedParamSubpaths` を含めてキャッシュ無効化漏れを防止する。

### 1-B. ループ `break` 時の脱出状態合流による不変条件保持
- **課題**: `checkLoop` で `breaks.length > 0` のとき、`havocModPaths(modPaths, st)` のみを行いループ不変条件 `invs` や `break` 経路の状態を保持していなかった。そのため、`break` を 1 つ含むだけで後続コード・次ループで `UNKNOWN` になっていた。
- **方針**:
  1. `!isDo && breaks.length > 0 && breaks.length <= 16` のとき、通常終了状態（`!exitFalseSt.terminated` なら `exitFalseSt`）と各 `break` 時点の実到達状態 `b` を `loopSt.assumptions.length` 基準で `joinInto` 畳み込み合流する。
  2. `isDo && breaks.length > 0 && backEdges.length === 0 && breaks.length <= 16` の場合も同様に `breaks` を合流する。
  3. `break` 前に不変条件を壊す変更があれば `b.env` が新しい値を持つため false-proved にならず、複数脱出路の合流では `pathHavoced = true`（および任意脱出路の `!pathExact` 伝播）により誤反例（false `failed`）も防ぐ。上限超過時および `isDo` の複合脱出時は既存の保守的 `havocModPaths` へフォールバックする。
- **検証済み範囲**:
  - `pnpm run typecheck`・`pnpm run typecheck:sample`: 0 エラー
  - `stage4-b.test.ts`（1-A ポジティブ/ネガティブ・1-B ポジティブ/ネガティブ各新設テスト含む）・`review-prover-codegen.test.ts`・`audit-regressions.test.ts`・`emit-c-wasm.test.ts`: 59/59 パス
  - `node packages/compiler/src/cli.ts prove --strict --all examples/synth-pad/dsp.ts`: `proved=57 failed=0 unknown=0 timeout=0`
  - `pnpm test`: 50/50 files・530/530 tests 全件パス

---

## Step 2: `triad run` キャッシュの正確性向上と重複整理

- **課題**:
  1. `cli.ts` の `computeRunCacheKey` が `.c.d.ts` 本体はハッシュするものの、`CC` / `PKG_CONFIG_PATH` / `TRIAD_NODE_INCLUDE_DIR` / `TRIAD_DLLTOOL` / `TRIAD_WASM_CC` / `TRIAD_WASM_LD` 等のツールチェーン環境変数や、C FFI が `#include` する外部 `.h`／ローカル静的・共有ライブラリの変更を含めていない。
  2. `native.ts` の `computeCacheHash` も `fingerprintCIncludes` のみをハッシュしており、リンクする静的・共有ライブラリ（`.a`/`.so`/`.dylib`/`.lib`）の再ビルドで古い `.node` キャッシュにヒットしていた。
  3. `cli.ts` の `pruneRunCacheDir` が `build-cache.ts` の `pruneCacheDir` と重複しており、`shortcut:` コメント通り未統合のまま残っている。
- **実施内容**:
  - `build-cache.ts` の `pruneCacheDir` に `includeDirs?: boolean` オプション（`.tmp-`/`.stale-` 保護および `lstatSync` によるシンボリックリンク非削除維持）を追加し、`cli.ts` の `pruneRunCacheDir` を統合削除した。
  - `build-cache.ts` に `fingerprintCLibs` と `fingerprintCFfiSpecs` を追加し、`cli.ts` の `computeRunCacheKey`（`RUN_CACHE_VERSION = "triad-run-v3"`）へバックエンド別ツールチェーン環境変数および C FFI スペック指紋（`c:` 検出時のみ）を組み込んだ。通常のウォームヒット経路で重いモジュールや外部プロセスを起動しない構造も維持した。
  - `native.ts` の `computeCacheHash` へ `fingerprintCLibs(ldflags)` を組み込み、リンク先ライブラリの更新で `.node` キャッシュも確実に無効化されるようにした。
- **検証済み範囲**:
  - `pnpm run typecheck`・`pnpm run typecheck:sample`: 0 エラー
  - `stage5a-app.test.ts`（C FFI `.h` 編集・`.a` 再ビルド・`PKG_CONFIG_PATH` 切替時の `triad run` キャッシュ無効化テスト含む）・`cli.test.ts`・`review-runtime-build.test.ts`（`pruneCacheDir({ includeDirs: true })`・`fingerprintCLibs` テスト含む）・`boost-regressions.test.ts`・`emit-c-wasm.test.ts`: 64/64 パス
  - `pnpm test`: 50/50 files・532/532 tests 全件パス

---

## Step 3: CI・リリース品質ゲートの強化

- **課題**:
  1. `.github/workflows/ci.yml` の Windows ジョブが 31 ファイルの手動ホワイトリスト実行になっており、新規テストや `stage4-*` / `audit-regressions` / `external-package` 等が自動実行されない。
  2. Linux CI に SDL3 / Playwright Chromium が入っておらず、`stage5b2-*` の実機テストや Browser AudioWorklet E2E がスキップされている。
  3. `.github/workflows/publish.yml` に `build` + `typecheck` のみでテスト実行ゲートがない。
- **実施内容**:
  - **Windows テストのクロスプラットフォーム整備＆網羅拡大**: `helpers.ts` へ `HAS_ASAN` を追加し、`mbt-state-machines.test.ts`・`stage4-b.test.ts`・`stage4-c.test.ts`・`review-prover-codegen.test.ts` の ASan 実行／`chmodSync` 箇所へ最小限の OS ガードを導入、`stage4-d.test.ts` を Windows `"junction"` 対応、`external-package.test.ts` を `file:` スラッシュ正規化＋`process.execPath` 経由実行へ統一した。これにより `.github/workflows/ci.yml` の Windows ジョブを 31 ファイル手動ホワイトリストから POSIX/ASan 専用 11 ファイル除外方式（`39` ファイル網羅＋新規テスト自動包含）へ転換した。
  - **Linux CI の SDL3 / Browser E2E 必須化**: `.github/workflows/ci.yml` の `linux` ジョブに `cmake` / `ninja-build` ＋キャッシュ付き純オフスクリーン／ダミーオーディオ構成の SDL3 3.2.8 ビルド、およびキャッシュ付き Playwright `1.52.0` (`chromium-headless-shell` + `TRIAD_REQUIRE_BROWSER_E2E=1`) を追加した。
  - **公開前テストゲート**: `.github/workflows/publish.yml` に `clang lld pkg-config` 導入と `external-package.test.ts` / `cli.test.ts` / `emit-c-wasm.test.ts` の実行ステップを追加した。
- **検証済み範囲**:
  - `ci.yml` / `publish.yml` の YAML 構文チェックおよび除外リスト全 11 パスの実在確認: OK
  - `pnpm run typecheck`・`pnpm run typecheck:sample`: 0 エラー
  - 変更対象 7 テストファイル個別実行: **95 passed, 0 failed**
  - `pnpm test`: **50/50 files・532/532 tests** 全件パス（注: Linux CI 追加ステップおよび Windows ランナー上の実実行は GitHub Actions 上での次回実行対象）

---

## Step 4: DX・外部導入の摩擦低減

- **課題**:
  1. `triad build --target=browser --mode=app` で生成される `SharedArrayBuffer` / `AudioWorklet` アプリは `COOP`/`COEP` ヘッダ付き HTTP サーバーが必須だが、CLI に簡易プレビュー手段がない。
  2. `triad init` が生成する `tsconfig.json` の `include` が `["./*.ts", "./*.c.d.ts"]` 固定で、`src/` サブディレクトリ構成時に `tsc` 対象から外れる。また既存 `package.json` がある場合は推奨 `scripts` の案内がない。
- **実施内容**:
  - `cli.ts` の `triad init` が生成する `tsconfig.json` を `include: ["./**/*.ts", "./**/*.c.d.ts"]`・`exclude: ["node_modules", "dist", "dist-*", ".triad-cache"]` へ拡張し、既存 `package.json` スキップ時のテキスト出力に推奨 `scripts` / `--force` 案内を追記した（`--json` 互換維持）。
  - `cli.ts` に `startPreviewServer` と `triad preview [dir]`（`--port`/`-p`, `--host`, `--json`）を追加し、`Cross-Origin-Opener-Policy: same-origin` / `Cross-Origin-Embedder-Policy: require-corp` / `Cross-Origin-Resource-Policy: same-origin` 付き静的 HTTP サーバーとディレクトリトラバーサル／シンボリックリンク脱出防御、`node:http` の動的 import による軽量起動を維持した。
  - `README.md` / `README.ja.md` に `triad preview [dir]` の CLI リファレンスおよび `examples/web-synth` 起動例を追記した。
  - `cli.test.ts` に `init` 拡張確認および `preview`（COOP/COEP ヘッダ、`HEAD`/`POST`、トラバーサル/symlink 防御、`SIGTERM` 終了、引数バリデーション）テストを追加した。
- **検証済み範囲**:
  - `pnpm run typecheck`・`pnpm run typecheck:sample`: 0 エラー
  - `cli.test.ts`・`stage5a-app.test.ts`・`external-package.test.ts`・`emit-c-wasm.test.ts`: **35 passed, 0 failed**
  - `pnpm test`: **50/50 files・533/533 tests** 全件パス

---

## Step 5: `@kw4r3n/triad-sdl` / `@kw4r3n/triad-display` デスクトップ UI 基本機能拡張

- **課題**: 現行の `@kw4r3n/triad-sdl` は固定サイズウィンドウ（`SDL_CreateWindowAndRenderer(..., 0u, ...)`）、8×8 ASCII 固定デバッグテキスト、クリップボード・テキスト入力イベント未対応のため、本格的デスクトップ GUI には制約がある。
- **実施内容**:
  - **`@kw4r3n/triad-sdl`**（`addon-c.ts`, `index.ts`, `index.d.ts`）: 外部ライブラリ無依存のまま `openWindow(..., resizable?)` へ `SDL_WINDOW_RESIZABLE` フラグおよび `SDL_StartTextInput` / `SDL_StopTextInput` を導入し、`SDL_EVENT_WINDOW_RESIZED`（`{ kind: "resize", width, height }`）およびキュー内 UTF-8 ディープコピーで UAF を防いだ `SDL_EVENT_TEXT_INPUT`（`{ kind: "textInput", text }`）を追加した。さらに `SDL_GetClipboardText` / `SDL_SetClipboardText` による `getClipboardText` / `setClipboardText` を追加した。
  - **`@kw4r3n/triad-display`**（`index.ts`, `sdl.ts`, `web.ts`）: `DisplayConfig.resizable`（デフォルト `false`）、`DisplayEvent`（`"resize"` / `"textInput"`）、`DisplaySurface` の動的 `width` / `height` ゲッターと `async getClipboardText` / `setClipboardText` を追加し、SDL・Web（`ResizeObserver` + `window` `resize`、印字可能 `keydown` + IME `compositionend`、`navigator.clipboard`）・`FakeDisplay` で共通仕様を統一した。
  - **テスト整備**: `stage5b2-sdl.test.ts`（`resizable` フラグ、`resize` / `textInput` 実機イベントとポンプ跨ぎ文字列寿命、クリップボード UTF-8・長文・異常系）、`stage5b2-display.test.ts`（Fake/Web/SDL の `resize`・`textInput`・clipboard・型テスト）、`stage5b2-audio-sdl.test.ts` を拡張した。
- **検証済み範囲**:
  - `pnpm run build`・`pnpm run typecheck`・`pnpm run typecheck:sample`: 0 エラー
  - `stage5b2-sdl.test.ts`・`stage5b2-audio-sdl.test.ts`・`stage5b2-display.test.ts`・`stage5b2-synth-pad.test.ts`・`emit-c-wasm.test.ts`: **41/41 tests パス**
  - `pnpm test`: **50/50 files・534/534 tests** 全件パス

---

## Step 6: 長期保守性（巨大ファイルの段階的責務分割）

- **対象**: `wasm-runtime.ts`（~4,060 行）、`ir-lower.ts`（~3,840 行）、`emit-c-core.ts`（~3,280 行）、`core/internal.ts`（~2,600 行）、`prove-smt.ts`（~2,530 行）、`emit-c-napi.ts`（~2,510 行）、`managed-ownership.ts`（~2,490 行）、`ts-host.ts`（~2,050 行）。
- **実施内容**:
  - `packages/core/src/internal.ts`（2,600 → 171 行）を `internal-transfer.ts`（891 行）・`internal-test.ts`（921 行）・`internal-spawn.ts`（713 行）へ責務分割し、既存エクスポートを 100% 維持。あわせて `overlay-boundary.ts`（`E5003`）と `ts-host.ts`（`HostCaps` 解決）を `internal-*.ts` へ追従。
  - `packages/compiler/src/emit-c-napi.ts`（2,509 → 754 行）を `emit-c-napi-codec.ts`（694 行）・`emit-c-napi-handles.ts`（1,092 行）へ分割。
  - `packages/compiler/src/emit-c-core.ts`（3,278 → 2,530 → 1,478 行）から型登録・解析・定数テーブル群を `emit-c-core-analysis.ts`（806 行）へ、関数内式・コンテナ操作出力を `emit-c-core-expr.ts`（1,177 行）へ抽出。
  - `packages/compiler/src/wasm-runtime.ts`（4,061 → 3,485 → 1,355 行）から純 ES2024 の型・ランタイムコアを `wasm-runtime-types.ts`（503 行）、Codec/メモリ読み書きを `wasm-runtime-codec.ts`（719 行）、ハンドル管理を `wasm-runtime-handles.ts`（605 行）、所有権転送/ABIを `wasm-runtime-transfer.ts`（677 行）、リングホストテーブルを `wasm-runtime-ring.ts`（578 行）へ分割。
  - `packages/compiler/src/ir-lower.ts`（3,844 → 1,694 行）を `ir-lower-types.ts`（272 行）・`ir-lower-coerce.ts`（436 行）・`ir-lower-expr.ts`（897 行）・`ir-lower-calls.ts`（768 行）へ分割し、`FnLowererHost` リーフインターフェースで循環依存なしに結合。
  - `packages/compiler/src/prove-smt.ts`（2,619 → 821 行）を `prove-smt-types.ts`（211 行）・`prove-smt-expr.ts`（1,030 行）・`prove-smt-stmt.ts`（786 行）へ分割。
  - `packages/compiler/src/managed-ownership.ts`（2,492 → 1,215 行）を `managed-ownership-types.ts`（261 行）・`managed-ownership-assign.ts`（434 行）・`managed-ownership-borrows.ts`（760 行）へ分割。
  - `packages/compiler/src/ts-host.ts`（2,050 → 1,296 行）から tsconfig 探索/検証・`.c.d.ts` グラフ探索を `ts-host-tsconfig.ts`（275 行）、プロジェクトホスト構築・インターフェース群を `ts-host-project.ts`（573 行）へ抽出（`typescript/unstable/*` 実行時インポートは `ts-host.ts` 単一集約を維持）。
  - `packages/compiler/test/emit-c-wasm.test.ts` のモジュール隔離検査を分割後の `wasm-runtime*.ts` 6 ファイルすべてへ拡張し、合わせて全パッケージ配下の非テスト `.ts` ソースを 2,000 行未満（最大 `emit-managed.ts` 1,902 行）に収束。
- **検証済み範囲**:
  - `pnpm run build`: 6 パッケージ正常ビルド（`Built 6 packages.`）
  - `pnpm run typecheck`・`pnpm run typecheck:sample`: 0 エラー
  - `pnpm test`: **50/50 files・534/534 tests** 全件パス（循環依存・モジュール隔離チェック含む）

---

## 後続コミットによる最新状態（HEAD 時点）

Step 1〜6 完了後の後続コミット（`0536c03` / バージョン `0.20261208.1` 時点）で、以下の点が進展している。

- **`triad run` キャッシュ（Step 2 後続）**: `computeRunCacheKey` は `packages/compiler/src/cli-run.ts` へ分離され、`RUN_CACHE_VERSION` は `"triad-run-v4"` に更新されている。
- **CLI `init` / `preview` 分離（Step 4 後続）**: `init` と `preview` の実装は `packages/compiler/src/cli-init-preview.ts` へ抽出され、`detectPackageManager` による複数パッケージマネージャ対応が追加されている。
- **CI と公開前ゲート（Step 3 後続）**:
  - `.github/workflows/ci.yml` の Playwright は `1.65.2` へ更新されている。
  - Windows CI は全 55 テストファイル中 45 ファイルを実行する（POSIX/ASan 専用の 10 ファイルを除外）。
  - `.github/workflows/publish.yml` はヘッドレス SDL3 3.2.8 ビルド、`pnpm run typecheck:gzlog`、および `pnpm test` 全件を実行する。
- **ファイル規模と追加分割（Step 6 後続）**: `packages/` 配下の非テスト `.ts` ファイルはすべて 2,000 行未満を維持している（最大は `packages/compiler/src/emit-managed.ts` の 1,912 行）。Step 6 以降に `strict-calls-containers.ts`、`cli-run.ts`、`cli-init-preview.ts` を追加分割した。

---

## 検証基準（各 Step 完了時）

1. `pnpm run typecheck` および `pnpm run typecheck:sample` がエラー 0。
2. `pnpm test`（全ユニット・MBT・回帰テスト、および `emit-c-wasm.test.ts` の循環依存／隔離チェック含む）が全件パス。
3. 変更対象に関連する CLI / サンプル実地検証（`triad prove`, `examples/synth-pad` 等）で回帰なし。
