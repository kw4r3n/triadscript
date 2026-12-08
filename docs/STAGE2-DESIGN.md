# TriadScript Stage 2 詳細設計

作成日: 2026-11-26  
ステータス: **完了（履歴記録）**  
親ドキュメント: [DESIGN-v0.md](DESIGN-v0.md) / [AGENTS.md](../AGENTS.md)

> [!NOTE]
> 本書は Stage 2 実装時の設計記録です。後続ステージで以下の変更が加わっています: パッケージ名を `@triad/*` から `@kw4r3n/triad-*` へ改称、Stage 5C-1 にて `strict`/`rt` の `T | null` を廃止し `T | undefined` へ統一、`wasm.ts` を削除（`wasm-runtime*.ts` へ再編）、Linux に加え macOS / Windows および `--target=native` をサポート。最新仕様は [AI-GUIDE.md](AI-GUIDE.md) / [LANGUAGE.md](LANGUAGE.md) を参照してください。

本書は、[DESIGN-v0.md §8](DESIGN-v0.md#8-%E6%AE%B5%E9%9A%8E%E7%9A%84%E3%83%AD%E3%83%BC%E3%83%89%E3%83%9E%E3%83%83%E3%83%97) に定める **Stage 2（`strict` / `rt` 型付き IR・所有権・C/Wasm バックエンド）** について、Task 2A および Task 2B/2C 着手に先立ち確定した設計判断と実装スライスをまとめたものです。

---

## 1. 確定した設計判断

### 1.1 Stage 2 共通基盤（Task 2A 確定項目）

1. **実行・`triad test` 統合**
   - `triad test` に `--backend=c|wasm|both` を統合し、**既定は `c`**（共有キャッシュ付き Node-API ビルド）とする。
   - `managed` 層のみのファイルはネイティブビルドを行わず JS 変換のみで実行する。
   - `--backend=both` で C と Wasm の出力・トラップ・生存確保数一致を差動検証する。
   - `strict` / `rt` の JS エミュレーションは一切作らない（[AGENTS.md](../AGENTS.md) 準拠）。

2. **ジェネリクス・高階関数**
   - ビルトインジェネリック（`Vec<T>`, `Slice<T>`, `Pool<T>`, `Handle<T>`, `ArenaBuf<T>`, `Result<T, E>`, `OwnedStruct<T>`, `Ref<T>`, `Mut<T>`）に加え、**ユーザ定義ジェネリック関数・型エイリアスの有限単相化**（`E4010` 多相再帰禁止を含む）を Stage 2 に含める。
   - 関数値の引数渡し・コールバック（`E4003`）は Stage 2 では扱わず次段へ先送りする。`managed` からのジェネリック `strict`/`rt` 関数への値参照も `E4003`、型引数推論不能な直接呼び出しは `E4002` とする。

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
   - `managed` 層での所有値に対する静的検査は局所境界検査（`E3007` 格納/捕獲禁止、`OwnedStruct` 部分ムーブ `E3003`、呼び出し箇所の `E3004`/`E3005`/`E3006`/`E3008` および `T013` グループ収集）に限定し、`managed` 内の移動後／解放後アクセスは実行時 `T008` トラップに委ねる。
   - 型付き IR ローワリング時に、型タグ付き平坦 `drop` 命令を **通常終端・上書き・早期 `return`・トラップ巻き戻し** の全経路へ自動挿入する。
   - 所有値のネスト規則として、コンテナ要素（`Vec`/`Slice`/`Pool`/`Arena`）は `Native & Copy` 限定とし、`OwnedStruct` フィールドは `Copy` に加えて直接の所有型（`Vec`/`Pool`/`Arena`/ネスト `OwnedStruct`）を許可する（`Slice` および所有ユニオン／オプション型は不可）。
   - **同一ルートからの複数部分スライス `v.borrowSlice(start, end)` に対する実行時重複検査 `T013`** を Stage 2 に含める（`Array.prototype.slice` のコピー意味論との衝突を避けるため `borrowSlice` に統一）。
   - 共有可変セル `OwnedCell<T>`（`T008` のセル用途）は需要が出るまで後回しにする。

6. **`managed <-> strict` 境界と `Disposable`**
   - `strict` から `managed` へ返された所有値は不透明ネイティブハンドル（C: Node-API External + Finalizer、Wasm: `FinalizationRegistry`）として受け渡し、`using` / `.dispose()` による決定的解放＋GC フォールバック回収＋解放済みアクセス時 `T008` トラップを備える。
   - `Vec<T>` / `Pool<T>` / `Arena` / `OwnedStruct<T>` はすべて `Disposable & { dispose(): void }` を実装し、`strict` 内では `OwnedStruct.create({ ... })` で生成する。`.dispose()` / `[Symbol.dispose]()` は `managed` 境界専用とし、`strict`/`rt` 内は自動平坦 Drop のみとする。
   - `validateTsConfig`（`E7003`）に `ESNext.Disposable`（または `Symbol.dispose` 互換の `lib` / `target`）必須チェックを含め、外部プロジェクトでの標準 `tsc` 互換を確保する。

7. **ASan / UBSan 検証**
   - 生成 C コードを **「純 C コア本体（Node-API 非依存）」** と **「薄い Node-API ラッパ」** に分離する。
   - Node-API 統合テストとは別に、純 C コアを `-fsanitize=address,undefined -fno-omit-frame-pointer` 付きのスタンドアロンバイナリとしてビルド・自動検証する（Node/V8 本体との `LD_PRELOAD` 競合を回避）。

8. **`strict` / `rt` 受理構文サブセット**
   - 受理する TS 構文は基本セット（`let`/`const`、`if`/`else`、`for`/`while`/`do-while`、`break`/`continue`、`return`、三項 `?:`、論理/比較/算術/ビット/複合代入、`??`、`switch`、契約/`panic`、readonly レコードリテラル、`Result`、ジェネリック関数・型エイリアス単相化）に絞る。
   - 分割代入、`for..of`、ラベル付き `break`/`continue`、関数オーバーロード、`Pick`/`Omit`/`Readonly` 型ユーティリティ等は明示診断で拒否し、実需に応じて追加する。

---

### 1.2 Task 2B / 2C 確定仕様（11 項目）

1. **`managed` コンテナハンドルの公開メソッド**
   - `Vec<T>`・`Slice<T>`・`Pool<T>` は `@triad/core` インターフェースの全メソッドを `managed` 側ハンドルでも公開する。
   - `Arena.alloc<T>` と `Arena.view<T>` は `strict`/`rt` 専用とし、`managed` からの呼び出し・参照は **`E4001`** とする（`remaining`・`reset`・`dispose` は `managed` でも許可）。

2. **`managed` `OwnedStruct<T>` フィールドの振る舞い**
   - `Copy` フィールドは getter/setter を公開する（`readonly` フィールドは getter のみ）。
   - ネストした所有フィールド（例: `st.items`）は **親ハンドル束縛の借用ビュー** を返す（親のムーブ／`dispose` 後アクセスおよびビューに対する `.dispose()` は実行時 **`T008`**）。
   - `managed` でも `OwnedStruct` 所有フィールドの抽出（部分ムーブ）は **`E3003`** で禁止する。また、所有値・`OwnedStruct`・借用に対する非宣言分割代入（`({ items } = s)`）は **`E3003`/`E3004`** で一律禁止する（宣言分割代入 `const { count } = s` は引き続き許可）。
   - `st.items = newVec` による上書き代入は `managed` でも許可する（旧値を Drop し、`newVec` をムーブ／無効化する）。

3. **`Ref<T>` / `Mut<T>` の許容内包型**
   - `Ref<T>` / `Mut<T>` の型引数は **`Slice`・`Vec`・`Pool`・`Arena`・`OwnedStruct` の 5 種に厳格限定**する。
   - `Copy` 型・`Option`・`Result`・ネスト借用への適用は `strict`/`rt`/`managed` すべてで **`E4002`** とする。

4. **`Test.eqSlice` と `deepEq`（`t.eq`）**
   - `Test.eqSlice` の引数を `Ref<Slice<T>>` へ変更し、`v.borrowSlice(...)` を `t.eqSlice` へ直接渡せるようにする。
   - `Handle<T>` と `ArenaBuf<T>` は値オブジェクトとして構造比較する。
   - 不透明ネイティブハンドル（`Vec`・`Slice`・`Pool`・`Arena`・`OwnedStruct`）は専用シンボル `NATIVE_HANDLE_SYMBOL`（`Symbol.for("triad.nativeHandle")`）を保持し、`deepEq` は空 `Object.keys` 誤一致を防いで参照同一性（`===`）で比較する。

5. **`managed` 層の `T013` スライス重複検査**
   - 同一ルート `borrowSlice` 引数を持つ呼び出しについて、**`managed -> strict/rt` と `managed -> managed` の両方**で `managedSliceGroups` を記録する（`managed -> managed` の借用引数追跡は直接関数・メソッド・静的キー付き要素アクセス・関数型変数を対象とし、`getFn()(x)` のような多段高階呼び出し結果は型付き変数への束縛を要求）。
   - `emit-managed.ts` は引数を単一評価一時変数へ評価した直後に統一的な実行時 `T013` 重複検査を挿入する。
   - 重複し得る借用 `Slice` 引数を持つ呼び出しでのオプショナルチェーン（`?.`）は **`E3005`**（`optional-chain-slice-overlap`）で静的禁止し、`if` による明示絞り込みを要求する。

6. **数値キャスト（`i8..u64`, `f32`, `f64`）**
   - 整数/`f64` → 浮動小数（`f32`/`f64`）は IEEE-754 最近接偶数丸めとし、トラップしない。
   - 整数キャスト（`i8..u64`）は全層で範囲と整数性を検査し、範囲外 Int→Int および NaN / ±Inf / 範囲外 / 小数部あり Float→Int はすべて **`T003`** をトラップする。`@triad/core` の JS 数値変換ヘルパも `Trap("T003", ...)` を送出するよう統一する。

7. **符号付き `<<` と型幅・境界値**
   - 符号付き整数 `<<` はビットシフト意味論とする（C 生成時は UBSan UB 回避のため対応する `uintN_t` でシフト、範囲外シフト量は **`T009`**）。
   - `i8`/`i16` の `>>>` は `uint8_t`/`uint16_t` として論理右シフトする。
   - `rem(INT_MIN, -1) === 0`（トラップせず 0 を返す；`divTrunc(INT_MIN, -1)` は `T001` オーバーフロー）。
   - `usize` は C / Wasm 共通で **`uint32_t` 固定**、OOM は **`T006`** とする。

8. **`strict` / `rt` の `===` / `!==`**
   - 許可: スカラー（同幅数値、`boolean`、文字列リテラル／ユニオン）、`Handle<T>`、`ArenaBuf<T>`、およびそれらの `Option` / `null` / `undefined` 比較（任意の `Option<T>` に対する `=== undefined` / `=== null` を含む）。
   - 禁止（**`E4002`**）: `Record`、`Result`、`taggedUnion`、および所有型に対する値比較。

9. **契約と `Vec<Option>.pop()`**
   - `Vec<T | undefined>` / `Vec<T | null>` 自体は引き続き許可するが、それらに対する `.pop()` 呼び出しは `strict`/`rt`・`managed` 両層で **`E4002`** で禁止する。
   - ループ `invariant` は IR ループノード（`while`/`doWhile`/`for`）の `invariants` フィールドへ昇格し、**ループ入口・各ステップ後・通常終了時** に評価する（`emit-managed.ts` と一致）。
   - `ensures` は **戻り値計算後かつ所有スロット Drop 前** に評価する（暗黙 `void` フォールスルーを含む）。

10. **`triad test --backend=c|wasm|both` と終了コード**
    - 単一バックエンド時は既存 NDJSON スキーマを維持する。
    - `--backend=both` は C と Wasm で `ok`、`trap`（`code` + `pos`）、`strict_internal_live`（`live_allocs - live_managed_handles === 0`）、全解放後の `live_allocs` を比較し、不一致時は `detail: { kind: "backend-mismatch", c, wasm }` を報告する（純 `managed` ファイルは JS のみ 1 回実行）。
    - ツールチェーン／ヘッダ欠落は終了コード **`2`**、生成 C/Wasm のコンパイル失敗は終了コード **`70`** とする。

11. **実装スコープと `spike/` 退役**
    - Stage 2 の `native.ts` は Linux 専用（`-shared -fPIC`、拡張ポイントに `shortcut:` コメントを明記）とする。
    - 新規 `emitProgram` API は増やさず、既存 `emitManagedJs` のオプション拡張でネイティブブリッジと `managed` `T013` を統合する。
    - Task 2C 完了時に `spike/sample/good.ts` と `spike/fixtures/bad.ts` を `packages/compiler/test/fixtures/` へ移設し、`spike/` およびその参照 5 箇所を削除する。

---

## 2. 段階的実装フェーズ

### 完了済み: Task 2A（フロントエンド & 型付き IR 土台）

- **2A-1**: `@triad/core` 拡充、`E7003` `ESNext.Disposable` 検証、`strict`/`rt` 型・数値幅・層・有限単相化検査（`E4010` 含む）。
- **2A-2**: 所有権・二級借用（`E3001`–`E3008`）・`managed` 局所境界検査・`T013` スライス重複グループ解析。
- **2A-3**: 本番型付き IR（`ir.ts`）と全経路平坦 `drop` ローワラ（`ir-lower.ts`）。

### 完了済み: Task 2B / 2C の 5 スライス（2B-0 → 2B-1 → 2B-2 → 2C-1 → 2C-2）

1. **Slice 2B-0: 複数ファイル 1-TU 基盤 ＋ 2A-3 バグ修正 ＋ 2B/2C 確定ルール適用**
   - 複数ファイル 1-TU 基盤: `IrFn.file`、`IrModule` ファイルエクスポート／`monoKey` マップ、`checkFilesWithStrict`、`lowerProgramToIr(graphFiles)`、`StrictCheckResult.managedCallTargets`、推論不能な `managed` ジェネリック呼び出しの `E4002` およびジェネリック `strict`/`rt` 値参照の `E4003`。
   - 2A-3 バグ 6 件の修正（ブロック本体 `ensures` の戻り値型変換と誤 Drop、`taggedUnion`/`Result` 絞り込み変換・共有フィールド `tag === ""`・`Result<T, never>` 変換、`lowerModuleConst` の暗黙 `0` フォールバック、`option === literal` の `f64` 推論、`switch` 非定数 `case` の評価順巻き上げ、`OwnedStruct.create(copyVar)` の `__copy` センチネル除去）。
   - 確定ルールの反映（`@triad/core` の `Test.eqSlice` `Ref<Slice<T>>`・`deepEq` ネイティブハンドルシンボル・`T003` チェック付き数値変換、`Ref`/`Mut` 5 型限定、`===`/`!==` 型限定、`Vec<Option>.pop()` `E4002`、`managed` の `Arena.alloc`/`view` `E4001`、`managed` `OwnedStruct` 部分ムーブ `E3003` と `managed -> managed` `managedSliceGroups`、IR ループ `invariants` 昇格と暗黙 `void` `ensures` 評価順）。

2. **Slice 2B-1: 本番 C コード生成 ＋ ASan/UBSan スタンドアロン検証**
   - 純 C コア本体（型レイアウト、チェック付き算術／`T003` キャスト／`T009` シフト／`rem(INT_MIN,-1)=0`／境界／`T013`／契約・ループ不変条件・`ensures`／平坦 Drop ＋ トラップ巻き戻し）と薄い Node-API ラッパ（`Vec`/`Slice`/`Pool`/`Arena`/`OwnedStruct` 全メソッド・親束縛ビュー・`T008`・Finalizer・`live_allocs`/`live_managed_handles` 計測）。
   - 純 C コアに対する `-fsanitize=address,undefined -fno-omit-frame-pointer` スタンドアロン自動テスト。

3. **Slice 2B-2: `native.ts` ＋ `emitManagedJs` ブリッジ ＋ `triad test --backend=c`**
   - Linux 専用 `-shared -fPIC` キャッシュ付きビルド（`0o700` キャッシュ、ツールチェーン欠落 exit `2`、生成コード失敗 exit `70`）。
   - `emitManagedJs` オプション拡張による 1-TU ネイティブ関数ブリッジ、ジェネリック呼び出しリライト、および `managed` 統一 `T013` チェック挿入。
   - `triad test --backend=c` 統合（純 `managed` は JS のみ実行）。

4. **Slice 2C-1: 本番 Wasm バックエンド**
   - `szigyr` `sz_wasm_rt.h` ベースの 32 ビン分離フリーリスト Wasm ランタイム（リニアメモリラップアラウンド対策・OOM `T006` 含む）。
   - IR → Wasm コンパイル＋`wasm.ts` ホストランタイム（`FinalizationRegistry`、全コンテナ／`OwnedStruct` ハンドル、`live_allocs`/`live_managed_handles` 計測）。

5. **Slice 2C-2: `--backend=wasm|both` 差動検証 ＋ `spike/` 退役**
   - `triad test --backend=wasm|both` 統合と C vs Wasm 差動検証（`ok` / `trap` / `strict_internal_live` / `live_allocs`、`backend-mismatch` 報告）。
   - `spike/sample/good.ts`・`spike/fixtures/bad.ts` を `packages/compiler/test/fixtures/` へ移設し、`spike/` と参照 5 箇所を削除。

---

## 3. Stage 2 で意図的に先送りするもの

- 関数値の引数渡し（`E4003`）、`OwnedCell<T>`、`managed` からの直接 `Vec.create` / `Pool.create` / `Arena.create` / `OwnedStruct.create` 呼び出し
- `strict` / `rt` での分割代入、`for..of`、ラベル付き `break`/`continue`、関数オーバーロード、`Pick`/`Omit`/`Readonly` 型ユーティリティ
- macOS / Windows 向け `native.ts` ビルド対応（Stage 2 は Linux `-shared -fPIC` 限定）
- C FFI（`*.c.d.ts` / `headercheck`）・`Spawn` / `Ring`・AudioWorklet（**Stage 3**）
- `forAll` / 単一 C ビルド `mutate` / IR ベース SMT `prove` / 薄い `mcp`（**Stage 4**）
- `@triad/std`（`Fs`/`Net`/`Proc`/`Clock`/`Random`/`Log`/`Json` 分離）・`@triad/display` / `@triad/audio`（**Stage 5**）
