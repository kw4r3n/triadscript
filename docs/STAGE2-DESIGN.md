# TriadScript Stage 2 詳細設計

作成日: 2026-11-26  
親ドキュメント: [DESIGN-v0.md](DESIGN-v0.md) / [AGENTS.md](../AGENTS.md)

本書は、[DESIGN-v0.md §8](DESIGN-v0.md#8-%E6%AE%B5%E9%9A%8E%E7%9A%84%E3%83%AD%E3%83%BC%E3%83%89%E3%83%9E%E3%83%83%E3%83%97) に定める **Stage 2（`strict` / `rt` 型付き IR・所有権・C/Wasm バックエンド）** について、着手に先立ち確定した設計判断と実装フェーズをまとめたものです。

---

## 1. 確定した設計判断（8 項目）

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
   - `strict` / `rt` 内での素の `number` 注釈は `f64` として受理し（幅混在は引き続き `E2003`）、符号不定の素の `bigint` は `E4002` で禁止して `i64` / `u64` 明記を強制する。数値変換関数（`i8`..`f64`, `i64`, `u64`）の引数はすべて `number | bigint` を受け付ける。
   - 算術・シフトは **既定チェック付き**（オーバーフロー `T001`・ゼロ除算 `T007`・シフト範囲外 `T009`）とし、Stage 4 の SMT `--release` 除去と接続する。
   - 整数に対する `/`・`/=` 演算子は禁止し（`E2007` → `divTrunc(a, b)` を誘導）、標準 TS の浮動小数 `/` との暗黙の意味すり替えを防ぐ。整数 `%`・`%=` は `T007` 付きで許可する。
   - `divTrunc(a, b)` / `rem(a, b)` / `wrapAdd(a, b)` / `wrapSub(a, b)` / `wrapMul(a, b)`（すべて 2 引数）は `strict` / `rt` 専用プリミティブとし、`managed` からの呼び出しは `E4001` で禁止する。
   - `Math.*` / `Number.*` は、プラットフォーム間でビット一致する IEEE-754 決定論サブセット（`Math.abs`/`sqrt`/`floor`/`ceil`/`trunc`/`round`/`sign`/`fround`/`min`/`max`/`PI`/`E`、`Number.isFinite`/`isNaN`/`isInteger`/定数）のみ `strict` / `rt` で許可し、`sin`/`pow` 等は `E4001` とする。

4. **ユニオン・オプション型**
   - `Result<T, E>`・文字列リテラルユニオン・`kind` 判別付きタグユニオンに加え、**`T | null` と `T | undefined` の両方を許可**する（`managed` 層の `T | undefined` / `??` と記法を揃える）。
   - `@triad/core` の失敗・空戻り値（`Vec.pop()`, `Pool.insert()`, `Arena.alloc()`）は標準 TS と統一しすべて **`T | undefined`** を返す。
   - ネイティブ層内部では共通のタグ付き表現（`{ bool some; T val; }` 相当）に落とし、境界マーシャリング時に元型に応じて `null` または `undefined` へ復元する（同一ユニオン内での `null | undefined` 混在は不可）。
   - `Result<Owned, E>` や `Owned | undefined` はローカル変数および関数戻り値で許可する。

5. **所有権・借用・Drop**
   - 線形/アフィンムーブ（`E3001` ムーブ後使用、`E3002` ループ内ムーブ、`E3003` 部分ムーブ）、二級借用 `Ref<T>` / `Mut<T>`（`E3004` エスケープ禁止、`E3006` `Ref→Mut` 昇格禁止）、排他エイリアス検査（`E3005`）、`managed` コンテナ/クロージャ格納禁止（`E3007`）、無効プレース禁止（`E3008`）を専用フロントで検査する。
   - `managed` 層での所有値に対する静的検査は局所境界検査（`E3007` 格納/捕獲禁止＋`strict`/`rt` 呼び出し箇所の `E3004`/`E3005`/`E3006`）に限定し、`managed` 内の移動後／解放後アクセスは実行時 `T008` トラップに委ねる。
   - 型付き IR ローワリング時に、型タグ付き平坦 `drop` 命令を **通常終端・上書き・早期 `return`・トラップ巻き戻し** の全経路へ自動挿入する。
   - 所有値のネスト規則として、コンテナ要素（`Vec`/`Slice`/`Pool`/`Arena`）は `Native & Copy` 限定とし、`OwnedStruct` フィールドは `Copy` に加えて直接の所有型（`Vec`/`Pool`/`Arena`/ネスト `OwnedStruct`）を許可する（`Slice` および所有ユニオン／オプション型は不可）。
   - **同一ルートからの複数部分スライス `v.borrowSlice(start, end)` に対する実行時重複検査 `T013`** を Stage 2 に含める（`Array.prototype.slice` のコピー意味論との衝突を避けるため `borrowSlice` に統一）。
   - 共有可変セル `OwnedCell<T>`（`T008` のセル用途）は需要が出るまで後回しにする。

6. **`managed <-> strict` 境界**
   - `strict` から `managed` へ返された所有値は不透明ネイティブハンドル（C: Node-API External + Finalizer、Wasm: `FinalizationRegistry`）として受け渡し、`using` / `.dispose()` による決定的解放＋GC フォールバック回収＋解放済みアクセス時 `T008` トラップを備える。
   - `Vec<T>` / `Pool<T>` / `Arena` / `OwnedStruct<T>` はすべて `Disposable & { dispose(): void }` を実装し、`strict` 内では `OwnedStruct.create({ ... })` で生成する。`.dispose()` / `[Symbol.dispose]()` は `managed` 境界専用とし、`strict`/`rt` 内は自動平坦 Drop のみとする。
   - `validateTsConfig`（`E7003`）に `ESNext.Disposable`（または `Symbol.dispose` 互換の `lib` / `target`）必須チェックを追加し、外部プロジェクトでの標準 `tsc` 互換を確保する。
   - コンテナ・構造体の生成および本体操作は `strict` 関数側で行い、`managed` 側はハンドル保持・受け渡し・最小読み書き（`Vec` の `length`/`get`/`set` 等）に限定する。

7. **ASan / UBSan 検証**
   - 生成 C コードを **「純 C コア本体（Node-API 非依存）」** と **「薄い Node-API ラッパ」** に分離する。
   - Node-API 統合テストとは別に、純 C コアを `-fsanitize=address,undefined -fno-omit-frame-pointer` 付きのスタンドアロンバイナリとしてビルド・自動検証する（Node/V8 本体との `LD_PRELOAD` 競合を回避）。

8. **`strict` / `rt` 受理構文サブセット（Task 2A 範囲）**
   - 2A で受理する TS 構文は基本セット（`let`/`const`、`if`/`else`、`for`/`while`/`do-while`、`break`/`continue`、`return`、三項 `?:`、論理/比較/算術/ビット/複合代入、`??`、`switch`、契約/`panic`、readonly レコードリテラル、`Result`、ジェネリック関数・型エイリアス単相化）に絞る。
   - 分割代入、`for..of`、ラベル付き `break`/`continue`、関数オーバーロード、`Pick`/`Omit`/`Readonly` 型ユーティリティ等は 2A では非対応（明示診断で拒否）とし、実需に応じて追加する。

---

## 2. 段階的実装フェーズ（2A → 2B → 2C）

1. **Task 2A: フロントエンド & 型付き IR（土台）**
   - **2A-1（`@triad/core` 拡充 ＋ `strict`/`rt` 型・層・単相化検査）**:
     - `packages/core/src/index.ts` に `i8..u32`・全数値変換の `number | bigint` 引数・2 引数 `divTrunc`/`rem`/`wrapAdd`/`wrapSub`/`wrapMul`・`Pool`/`Handle`/`Arena`/`ArenaBuf`・`Vec`/`Slice` 追加メソッド（`borrowSlice`/`fill`/`pop`/`clear`/`Vec.filled`）・`OwnedStruct.create`・`Disposable & { dispose(): void }` を定義。
     - `validateTsConfig`（`E7003`）へ `ESNext.Disposable` 互換チェック、`explain.ts` へ `E4010` 追加および `T008` 文言更新、`CORE_CONTAINER_MUTATORS`（`E6002`）へ `fill` 追加を実施。
     - `TypeNode` + `TsProjectHost.resolveAliased` ベースの `strict`/`rt` 型・層・有限単相化検査器を `checkLoadedSourceFile` へ統合し（`query.ts` の仮判定置換含む）、既存 Stage 1 テスト 3 件（`variance-and-query.test.ts` / `overlay.test.ts` / `stage1-hardening.test.ts`）の期待値を移行。
   - **2A-2（所有権・借用・`T013` スライス重複解析）**:
     - `E3001`–`E3008`・`managed` 局所境界検査・`T013` 同一ルート部分スライス重複グループ解析を実装。
   - **2A-3（本番型付き IR ＋ 全経路平坦 `drop` ローワリング）**:
     - `spike/ir.ts`・`spike/lower.ts` を本番 IR へ昇格・拡張し、一意ローカルスロット（シャドーイング対応）と通常終端/上書き/早期 `return`/トラップ巻き戻しの型タグ付き平坦 `drop`、IR スナップショットおよび全診断の正例/負例テストを追加。
2. **Task 2B: 本番 C バックエンド + ASan/UBSan**
   - 純 C コア本体＋薄い Node-API ラッパのコード生成、`native.ts`（キャッシュ付き高速ビルド・`0o700` プライベートキャッシュ・リエントラントな実行コンテキスト）。
   - 不透明ネイティブハンドル（`using`/`.dispose()`/GC Finalizer/`T008`）、`ASan + UBSan` スタンドアロン自動テスト、`triad test --backend=c` 統合。
3. **Task 2C: 本番 Wasm バックエンド + 差動検証**
   - 32 ビン分離フリーリストを備えた Wasm ランタイム（`szigyr` `sz_wasm_rt.h` ベース）と `wasm.ts`（`FinalizationRegistry`・リニアメモリラップアラウンド対策含む）。
   - `triad test --backend=wasm|both` 統合、C vs Wasm 差動テスト、Stage 0 `spike/` 資産の整理・退役。

---

## 3. Stage 2 で意図的に先送りするもの

- 関数値の引数渡し（`E4003`）、`OwnedCell<T>`、`managed` からの直接 `Vec.create` / `Pool.create` / `Arena.create` / `OwnedStruct.create` 呼び出し
- `strict` / `rt` での分割代入、`for..of`、ラベル付き `break`/`continue`、関数オーバーロード、`Pick`/`Omit`/`Readonly` 型ユーティリティ
- C FFI（`*.c.d.ts` / `headercheck`）・`Spawn` / `Ring`・AudioWorklet（**Stage 3**）
- `forAll` / 単一 C ビルド `mutate` / IR ベース SMT `prove` / 薄い `mcp`（**Stage 4**）
- `@triad/std`（`Fs`/`Net`/`Proc`/`Clock`/`Random`/`Log`/`Json` 分離）・`@triad/display` / `@triad/audio`（**Stage 5**）

---

## 4. Task 2A 着手前の確認メモ

- 開発環境のツールチェーン存在確認済み（`cc` / `clang` + `libasan.so` / `libubsan.so` / `libclang_rt.asan-x86_64.so` + `/usr/bin/wasm-ld`）。ASan/UBSan 実バイナリのコンパイル・実行検証は Task 2B 着手時に行う。
- `szigyr` 参照資産の `Pool` / `Handle` / `Arena` / `ArenaBuf` / `Vec` / `Slice` メソッド署名と `@triad/core` 仕様の突合完了（`OwnedStruct.create`・`T | undefined`・`borrowSlice`・`Disposable` 方針を確定済み）。`szigyr/packages/compiler/src/layout.ts` および `emit-c.ts` の詳細メモリレイアウトは Task 2A-3 / Task 2B 着手時に確認する。
