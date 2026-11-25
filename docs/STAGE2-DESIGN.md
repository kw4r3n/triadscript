# TriadScript Stage 2 詳細設計

作成日: 2026-11-26  
親ドキュメント: [DESIGN-v0.md](DESIGN-v0.md) / [AGENTS.md](../AGENTS.md)

本書は、[DESIGN-v0.md §8](DESIGN-v0.md#8-%E6%AE%B5%E9%9A%8E%E7%9A%84%E3%83%AD%E3%83%BC%E3%83%89%E3%83%9E%E3%83%83%E3%83%97) に定める **Stage 2（`strict` / `rt` 型付き IR・所有権・C/Wasm バックエンド）** について、着手に先立ち確定した設計判断と実装フェーズをまとめたものです。

---

## 1. 確定した設計判断（7 項目）

1. **実行・`triad test` 統合**
   - `triad test` に `--backend=c|wasm|both` を統合し、**既定は `c`**（共有キャッシュ付き Node-API ビルド）とする。
   - `managed` 層のみのファイルはネイティブビルドを行わず JS 変換のみで実行する。
   - `--backend=both` で C と Wasm の出力・トラップ・生存確保数一致を差動検証する。
   - `strict` / `rt` の JS エミュレーションは一切作らない（[AGENTS.md](../AGENTS.md) 準拠）。

2. **ジェネリクス・高階関数**
   - ビルトインジェネリック（`Vec<T>`, `Slice<T>`, `Pool<T>`, `Handle<T>`, `ArenaBuf<T>`, `Result<T, E>`, `OwnedStruct<T>`, `Ref<T>`, `Mut<T>`）に加え、**ユーザ定義ジェネリック関数・型エイリアスの有限単相化**（`E4010` 多相再帰禁止を含む）を Stage 2 に含める。
   - 関数値の引数渡し・コールバック（`E4003`）は Stage 2 では扱わず次段へ先送りする。

3. **数値・算術意味論**
   - 全数値型（`i8`..`usize`, TS `bigint` ベースの `i64`/`u64`, `f32`/`f64`）に対し、厳密なビット幅・符号の検査（`E2003` 混在演算禁止、`E2008` リテラル範囲検証）を行う。
   - 算術・シフトは **既定チェック付き**（オーバーフロー `T001`・ゼロ除算 `T007`・シフト範囲外 `T009`）とし、Stage 4 の SMT `--release` 除去と接続する。
   - 整数に対する `/` 演算子は禁止し（`E2007` → `divTrunc(a, b)` を誘導）、標準 TS の浮動小数 `/` との暗黙の意味すり替えを防ぐ。
   - ラップアラウンド演算が必要な場合は明示関数 `wrapAdd` / `wrapSub` / `wrapMul` を用いる。

4. **ユニオン・オプション型**
   - `Result<T, E>`・文字列リテラルユニオン・`kind` 判別付きタグユニオンに加え、**`T | null` と `T | undefined` の両方を許可**する（`managed` 層の `T | undefined` / `??` と記法を揃える）。
   - ネイティブ層内部では共通のタグ付き表現（`{ bool some; T val; }` 相当）に落とし、境界マーシャリング時に元型に応じて `null` または `undefined` へ復元する（同一ユニオン内での `null | undefined` 混在は不可）。

5. **所有権・借用・Drop**
   - 線形/アフィンムーブ（`E3001` ムーブ後使用、`E3002` ループ内ムーブ、`E3003` 部分ムーブ）、二級借用 `Ref<T>` / `Mut<T>`（`E3004` エスケープ禁止、`E3006` `Ref→Mut` 昇格禁止）、排他エイリアス検査（`E3005`）、`managed` コンテナ/クロージャ格納禁止（`E3007`）、無効プレース禁止（`E3008`）を専用フロントで検査する。
   - 型付き IR ローワリング時に、型タグ付き平坦 `drop` 命令を **通常終端・上書き・早期 `return`・トラップ巻き戻し** の全経路へ自動挿入する。コンテナ要素は `Native & Copy` に限定する。
   - **同一ルートからの複数部分スライス `v.slice(a, b)` に対する実行時重複検査 `T013`** を Stage 2 に含める。
   - 共有可変セル `OwnedCell<T>`（`T008` のセル用途）は需要が出るまで後回しにする。

6. **`managed <-> strict` 境界**
   - `strict` から `managed` へ返された所有値は不透明ネイティブハンドル（C: Node-API External + Finalizer、Wasm: `FinalizationRegistry`）として受け渡し、`using` / `.dispose()` による決定的解放＋GC フォールバック回収＋解放済みアクセス時 `T008` トラップを備える。
   - コンテナ・構造体の生成および本体操作は `strict` 関数側で行い、`managed` 側はハンドル保持・受け渡し・最小読み書き（`Vec` の `length`/`get`/`set` 等）に限定する。

7. **ASan / UBSan 検証**
   - 生成 C コードを **「純 C コア本体（Node-API 非依存）」** と **「薄い Node-API ラッパ」** に分離する。
   - Node-API 統合テストとは別に、純 C コアを `-fsanitize=address,undefined -fno-omit-frame-pointer` 付きのスタンドアロンバイナリとしてビルド・自動検証する（Node/V8 本体との `LD_PRELOAD` 競合を回避）。

---

## 2. 段階的実装フェーズ（2A → 2B → 2C）

1. **Task 2A: フロントエンド & 型付き IR（土台）**
   - `@triad/core` の Stage 2 API 拡充（`Pool`, `Handle`, `Arena`, `ArenaBuf`, `divTrunc`, `rem`, `wrapAdd`/`wrapSub`/`wrapMul` 等）。
   - `strict`/`rt` 専用検査器（数値幅・層呼び出し `E4001`–`E4005`・有限単相化 `E4010`・所有権/借用 `E3001`–`E3008`・`T013` スライス重複グループ解析）。
   - 型付き IR と平坦 `drop` ローワリング、IR スナップショットおよび全診断の負例/正例テスト。
2. **Task 2B: 本番 C バックエンド + ASan/UBSan**
   - 純 C コア本体＋薄い Node-API ラッパのコード生成、`native.ts`（キャッシュ付き高速ビルド・`0o700` プライベートキャッシュ・リエントラントな実行コンテキスト）。
   - 不透明ネイティブハンドル（`using`/`.dispose()`/GC Finalizer/`T008`）、`ASan + UBSan` スタンドアロン自動テスト、`triad test --backend=c` 統合。
3. **Task 2C: 本番 Wasm バックエンド + 差動検証**
   - 32 ビン分離フリーリストを備えた Wasm ランタイム（`szigyr` `sz_wasm_rt.h` ベース）と `wasm.ts`（`FinalizationRegistry`・リニアメモリラップアラウンド対策含む）。
   - `triad test --backend=wasm|both` 統合、C vs Wasm 差動テスト、Stage 0 `spike/` 資産の整理・退役。

---

## 3. Stage 2 で意図的に先送りするもの

- 関数値の引数渡し（`E4003`）、`OwnedCell<T>`、`managed` からの直接 `Vec.create` / `Pool.create` / `Arena.create` 呼び出し
- C FFI（`*.c.d.ts` / `headercheck`）・`Spawn` / `Ring`・AudioWorklet（**Stage 3**）
- `forAll` / 単一 C ビルド `mutate` / IR ベース SMT `prove` / 薄い `mcp`（**Stage 4**）
- `@triad/std`（`Fs`/`Net`/`Proc`/`Clock`/`Random`/`Log`/`Json` 分離）・`@triad/display` / `@triad/audio`（**Stage 5**）

---

## 4. Task 2A 着手前の確認メモ

- 開発環境における `cc` / `clang` での `-fsanitize=address,undefined` リンク・実行可否（`libasan`/`libubsan` 有無）の実機確認。
- `szigyr` 参照資産の `Pool` / `Handle` / `Arena` / `ArenaBuf` メソッド署名と `packages/core/src/index.ts` エクスポート仕様の最終突合。
