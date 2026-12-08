# Rhifill 再構築に向けた橋渡しメモ（単独ネイティブアプリ・SDL3 公式ラッパ基盤）

作成日: 2026-12-04  
改訂日: 2026-12-04（ゼロベース方針へ全面改訂）  
ステータス: 完了（Phase 1〜4 実装済み）  
対象: Rhifill（`/home/kw4/Work/Projects/Tools/rhifill` の `zig-final:PRODUCT.md`）← TriadScript（`/home/kw4/Work/Projects/Tools/triadscript`）  
開始時点: TriadScript `0.20261204.1`（[IMPROVEMENT-PLAN.md](IMPROVEMENT-PLAN.md) Step 1〜6 完了時点） / 現行リリース: `0.20261208.1`  
関連ドキュメント: [AGENTS.md](../AGENTS.md) / [AI-GUIDE.md](AI-GUIDE.md) / [IMPROVEMENT-PLAN.md](IMPROVEMENT-PLAN.md) / [RHIFILL-PARITY-GAP.md](RHIFILL-PARITY-GAP.md) / [REALWORLD-REPORT-MICRODAW.md](REALWORLD-REPORT-MICRODAW.md)

---

## 1. 方針の前提（ゼロベース再構築）

旧 Rhifill（Zig / Nyrwvy 由来の `liblayout.so` / `ny_*` C ABI / 既存 `bridge.c` 分割）の内部実装や関数境界を再現することは前提としない。  
`/home/kw4/Work/Projects/Tools/rhifill` の `zig-final:PRODUCT.md` が定義する製品仕様を、**Node.js 非依存の TriadScript 単独ネイティブアプリ**としてゼロから自然に記述・検証・ビルドできる基盤を整備する。

### 確定した 4 つの設計方針

1. **単独ネイティブアプリを主軸とする（`--target=native --mode=app`）**
   - 端末エミュレータは日常的に複数ウィンドウを素早く開閉するため、Node.js / V8 の起動レイテンシと常駐メモリを排した単独実行ファイルを出力の主軸とする。
   - 共有ライブラリ出力（`--mode=lib`）は本計画では必須とせず、将来の切り出し余地のみ意識する。
2. **TriadScript 側へ極力寄せ、書く意味がない低レイヤ結合だけを薄い C シムへ残す**
   - イベントループ、レイアウト・文字送り比（1:2 / 2:3 / 3:5）、ペイン/タブ管理、設定・色・キーバインド解釈、エージェント状態推定、メニュー・IME 状態制御、セッション管理は TriadScript（`strict` / `rt`）で記述し、`triad prove --strict` と `triad mutate` の対象にする。
   - `libghostty-vt`・FreeType / HarfBuzz グリフキャッシュ・POSIX `openpty` + `epoll` wake スレッド・`SDL_Event` 共用体のような、TriadScript で書くほど複雑化する低レイヤ C 結合のみを薄いフラット C シムに閉じ込める（`FixedArray` や C 共用体直叩きをコンパイラへ持ち込まない）。
3. **公式ネイティブ UI パッケージを `@kw4r3n/triad-sdl/native` として整備する**
   - バックエンドには **SDL3** を採用し、Wayland `text-input-v3`（fcitx5 日本語 IME・候補位置追従）・高 DPI・透過・ブロッキング待機＋外部 wake・GPU 2D 描画を単一基盤で提供する。
   - Node-API 前提の既存 `@kw4r3n/triad-sdl`（Node 向け）や Web/Fake 共通抽象の `@kw4r3n/triad-display` は肥大化させず疎結合を保ち、`strict` 単独ネイティブ向けサブパス `@kw4r3n/triad-sdl/native` として最適設計する。
4. **コンパイラ内蔵は最小エントリに留め、OS 機能は `@kw4r3n/triad-std/native` へ分離する**
   - [AGENTS.md](../AGENTS.md) §2 の不変条件に従い、ドメイン I/O をコンパイラ本体へハードコードしない。
   - ファイル読書き・環境変数・単調時計などの最小ネイティブ OS ユーティリティは `Capability` ベースの `@kw4r3n/triad-std/native` パッケージとして別立てで提供する。

---

## 2. 製品仕様（Rhifill `PRODUCT.md`）と維持すべき性能水準

### 製品要件の要点
- **対象環境**: Linux / Wayland / KDE Plasma（fcitx5 日本語 IME 確認環境、既定シェル `nu` / `RHIFILL_SHELL`）。
- **文字送りと描画整合**: 端末コアの論理セル幅 1 / 2 を保ちつつ、主フォントの実測幅または `cell_ratio` に応じて欧文:和文の文字送り比（1:2 / 2:3 / 3:5）を切り替え、カーソル・マウス選択・IME 変換候補矩形を描画座標へ一致させる。
- **操作面・並行作業**: ペイン分割・タブ管理、各ペイン独立 PTY、キーバインド・プレフィックス操作・右クリックメニュー、`$XDG_CONFIG_HOME/rhifill/rhifill.conf` による設定、KDE `WheelScrollLines` 連動、エージェント状態推定（実行中・入力待ち・完了）と非表示ペインの `notify-send` 通知。

### 目標性能水準（旧 Rhifill `zig-final:docs/native-io-render-optimization.md` 実測値）
- PTY 出力 → 画面表示レイテンシ: p50 `3.57 ms` / p95 `4.40 ms`
- 1 フレーム描画（OpenGL）: `1.28–2.95 ms`
- 300×100 グリッドの 1 行変更スナップショット: `0.011 ms`

---

## 3. 技術ギャップと 4 フェーズ実施計画

### Phase 1: コンパイラ基盤（単独ネイティブアプリ出力 ＋ `strict` / C FFI 3 点強化）— 実装済み（`84fb03f`）

実装モジュール: [build-native.ts](../packages/compiler/src/build-native.ts) / [emit-c-native.ts](../packages/compiler/src/emit-c-native.ts) / [cdecl.ts](../packages/compiler/src/cdecl.ts) / [packages/core/src/index.ts](../packages/core/src/index.ts)

1. **単独ネイティブ実行ファイル出力（`triad build --target=native --mode=app` / `triad run --target=native`）**
   - Node-API（`triad_napi.h` / `node_api.h`）非依存の [emit-c-core.ts](../packages/compiler/src/emit-c-core.ts) + [triad_core.h](../packages/compiler/src/c/triad_core.h) から直接 C `int main(int argc, char **argv)` を生成・コンパイル・リンクする。
   - エントリ規約は `"use owned"` または `"use rt"` な `export function main(...)`（引数に `Alloc` / `Ffi` / `Ref<Slice<u8>>` を任意順で許可、戻り値 `i32` または `void`）。
   - トラップ（`T001`–`T015`）発生時は `stderr` へコード・位置・メッセージを出力し、平坦 Drop 後に非ゼロ終了する。
2. **静的 UTF-8 バイト列リテラル `bytes("...")`**
   - `"use owned"` / `"use rt"`（safe）から静的文字列リテラルをゼロアロケーションの読み取り専用 `Slice<u8>`（`.rodata` 配置）として扱えるようにし、設定キー比較・エスケープシーケンス生成・UI ラベル・テスト記述の冗長さを解消する（C / Wasm 両バックエンド対応）。
3. **アンセーフポインタ補助 `Ptr.cstr("...")`・`Ptr.ofSlice(s)`・`Ptr.ofConstSlice(s)`**
   - `"use unsafe"` + C バックエンド限定で、NUL 終端 C 文字列リテラル（`ConstPtr<u8>`）および `Slice<T>` / `Vec<T>` から生ポインタ（`Ptr<T>` / `ConstPtr<T>`）への変換を提供し、`Vec`/`Arena` で整形したバッファを C API へ直接渡せるようにする。
4. **ローカル／パッケージ同梱 C シム宣言 `c:local:<header>[:<source>[:<pkg1,pkg2>]]`**
   - 従来のシステム `pkg-config` 専用の `c:<pkg>:<header>` に加え、パッケージやプロジェクトに同梱した薄い `.h` / `.c` シムを `.pc` ファイル手書きなしで `headercheck`・ネイティブビルド・`triad test`・`triad mutate`・`triad run` キャッシュ指紋へ統合する。

### Phase 2: `@kw4r3n/triad-std/native`（最小ネイティブ OS 基盤）— 実装済み（`f13bf26`）
- 実装モジュール: [packages/std/src/native.ts](../packages/std/src/native.ts)
- `"use owned"` 単独ネイティブアプリから `Ffi` 経由で使える最小の OS ユーティリティ（ファイル読書き・原子的書込・環境変数・CWD・単調時計・プロセス起動等）と、`rt`/`strict` 純粋バイト列・引数ヘルパー（`argsCount`, `argRange`, `bytesEqual`, `bytesStartsWith`, `joinPath`, `pushNulArg`）を提供する。
- `FakeFs` / `FakeClock` は引き続き `managed` 層のテストダブルとして維持し、単独ネイティブ側の設定パーサ・セッション管理・エージェント待機計算は `rt`/`strict` 純粋関数＋バイト列ヘルパーとして単体テストおよび SMT 証明を行う。

### Phase 3: `@kw4r3n/triad-sdl/native`（SDL3 ネイティブ UI パッケージ）— 実装済み（`e57e4ea`, `4c4f408`, `647464e`）
- 実装モジュール: [packages/sdl/src/native.ts](../packages/sdl/src/native.ts) / [packages/sdl/src/sdl_native_shim.c](../packages/sdl/src/sdl_native_shim.c)
- パッケージ内の薄いフラット C シム（`c:local:...` 経由で `SDL_Event` 共用体・マクロ等を隠蔽）と `strict` 向け型付き API を組み合わせ、以下を提供する：
  - **日本語 IME フル対応**: `SDL_EVENT_TEXT_EDITING`（preedit `text`, `start`, `length`）、`SDL_SetTextInputArea` による変換候補矩形の追従、開始/停止制御。
  - **ブロッキング待機と外部スレッド起床**: `waitEventTimeout` と `SDL_RegisterEvents` + `SDL_PushEvent` による外部スレッド（PTY `epoll` スレッド等）からの即時 wake。
  - **高解像度キー入力**: `scancode`, `keycode`, `unshifted`, `Super/GUI` 含む修飾ビット列。
  - **高 DPI・透過・ウィンドウ状態**: `SDL_WINDOW_HIGH_PIXEL_DENSITY`、ディスプレイ倍率・ピクセルサイズ変更イベント、`SDL_WINDOW_TRANSPARENT` + ブレンドモード、フォーカス取得/喪失、マウスウィンドウ離脱、動的タイトル、システムカーソル、クリップボード。
  - **GPU 描画と C 描画層協調**: `SDL_TEXTUREACCESS_TARGET` によるペイン別 Retained 描画、永続テクスチャ、クリップ矩形、および FreeType / HarfBuzz / `libghostty-vt` 描画層へ `SDL_Renderer*` / `SDL_Window*` を受け渡す不透明ハンドル取得。

### Phase 4: Rhifill 新規構築と性能検証 — 実装済み（`/home/kw4/Work/Projects/Tools/rhifill`）
- 上記 Phase 1〜3 の基盤上に Rhifill の `strict` / `rt` 本体＋最小 C シム（`libghostty-vt`・FreeType / HarfBuzz グリフアトラス・`openpty` + `epoll` wake）を `/home/kw4/Work/Projects/Tools/rhifill` で再構築した（旧 `zig-final` との機能差分・P0/P1 追従状況は [RHIFILL-PARITY-GAP.md](RHIFILL-PARITY-GAP.md) を参照）。
- 純粋ロジック層へ `triad prove --strict` と `triad mutate` を適用し、Wayland / KDE 実機で日本語 IME・文字送り・コピー整合・起動時間・常駐メモリ・フレーム描画時間・PTY→表示レイテンシを検証する。

---

## 4. 責務境界の整理

| 領域 | 担当 | 理由 |
| :--- | :--- | :--- |
| セル配置・1:2/2:3/3:5 文字送り計算・座標変換 | TriadScript (`strict` / `rt`) | 純粋計算＋境界証明（`prove`）＋変異テスト（`mutate`）が最も効く |
| ペイン分割・タブ・イベントループ・状態管理・メニュー・設定/キー解釈 | TriadScript (`strict`) | 所有権と平坦 Drop によりリーク・UAF をコンパイル時に防げる |
| ウィンドウ・IME・高 DPI・Retained テクスチャ・クリップボード | `@kw4r3n/triad-sdl/native` | SDL3 共用体・マクロを公式パッケージ内 C シムへ閉じ込め再利用可能にする |
| ファイル読書き・環境変数・単調時計 | `@kw4r3n/triad-std/native` | OS I/O をコンパイラへハードコードせず `Capability` 境界を保つ |
| `libghostty-vt`・FreeType/HarfBuzz アトラス・POSIX `openpty`+`epoll` | アプリ側 薄い C シム（`c:local:...`） | 複雑構造体・`ioctl`/システムコール・既存 C ライブラリの生ポインタ結合に徹する |

---

## 5. 参照ファイル索引

### TriadScript 側
- [AGENTS.md](../AGENTS.md) — アーキテクチャ不変条件・境界ルール
- [AI-GUIDE.md](AI-GUIDE.md) — TriadScript 実装・検証リファレンス
- [IMPROVEMENT-PLAN.md](IMPROVEMENT-PLAN.md) — Step 1〜6 完了時点の到達点
- [REALWORLD-REPORT-MICRODAW.md](REALWORLD-REPORT-MICRODAW.md) — `microdaw-ts` 実戦レポート（C 境界判断を含む）
- [packages/core/src/index.ts](../packages/core/src/index.ts) — `@kw4r3n/triad-core` 公開型・プリミティブ定義
- [packages/compiler/src/emit-c-core.ts](../packages/compiler/src/emit-c-core.ts) / [packages/compiler/src/c/triad_core.h](../packages/compiler/src/c/triad_core.h) — Node-API / Wasm 非依存の純 C11 コアエミッタ＆ランタイム
- [packages/compiler/src/build-native.ts](../packages/compiler/src/build-native.ts) / [packages/compiler/src/emit-c-native.ts](../packages/compiler/src/emit-c-native.ts) — 単独ネイティブ実行ファイル（`--target=native`）ビルド＆ `main` エミッタ
- [packages/compiler/src/cdecl.ts](../packages/compiler/src/cdecl.ts) / [packages/compiler/src/headercheck.ts](../packages/compiler/src/headercheck.ts) / [packages/compiler/src/native.ts](../packages/compiler/src/native.ts) — C FFI 宣言解析・ヘッダ検証・ネイティブコンパイル
- [packages/std/src/native.ts](../packages/std/src/native.ts) — `@kw4r3n/triad-std/native`（`rt`/`strict` バイト列・引数ヘルパー＆ `Ffi` 最小 OS ユーティリティ）
- [packages/sdl/src/native.ts](../packages/sdl/src/native.ts) / [packages/sdl/src/sdl_native_shim.c](../packages/sdl/src/sdl_native_shim.c) — `@kw4r3n/triad-sdl/native`（単独ネイティブ向け SDL3 バインディング＆薄い C シム）
- [packages/sdl/src/addon-c.ts](../packages/sdl/src/addon-c.ts) / [packages/sdl/src/index.d.ts](../packages/sdl/src/index.d.ts) — Node-API 向け `@kw4r3n/triad-sdl`

### Rhifill 側（仕様・参考実測）
- `/home/kw4/Work/Projects/Tools/rhifill` の `zig-final:PRODUCT.md` — 製品要件・技術前提・成功基準
- `/home/kw4/Work/Projects/Tools/rhifill` の `zig-final:docs/native-io-render-optimization.md` — 描画・PTY レイテンシの目標基準値
