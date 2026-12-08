# TriadScript Stage 4 詳細設計

作成日: 2026-11-28  
ステータス: **完了（Slices 4A–4D 実装済み・履歴記録）**  
親ドキュメント: [DESIGN-v0.md](DESIGN-v0.md) / [STAGE2-DESIGN.md](STAGE2-DESIGN.md) / [STAGE3-DESIGN.md](STAGE3-DESIGN.md) / [AGENTS.md](../AGENTS.md)

> [!NOTE]
> 本書は Stage 4 実装時の設計記録です。後続ステージでパッケージ名を `@triad/*` から `@kw4r3n/triad-*` へ改称し、`packages/core/src/internal.ts`・`emit-c-core.ts`・`emit-c-napi.ts`・`wasm-runtime.ts` 等を複数ファイルへ分割しています。最新仕様は [AI-GUIDE.md](AI-GUIDE.md) / [LANGUAGE.md](LANGUAGE.md) を参照してください。

本書は、[DESIGN-v0.md §8](DESIGN-v0.md#8-%E6%AE%B5%E9%9A%8E%E7%9A%84%E3%83%AD%E3%83%BC%E3%83%89%E3%83%9E%E3%83%83%E3%83%97) に定める **Stage 4（`t.forAll` / 単一 C ビルド＋JS 統合 `mutate` / IR ベース SMT `prove` / `build --release` 検査除去 / 薄い `triad mcp`）** について、Stage 3 完了時点の実コードと前身 `szigyr` v1 資産の照合、最小スパイク（`z3-solver@5.4.1`・`tsgo` `FileSystem` オーバーレイ）、および設計グリル（D1–D9）を経て確定した設計判断、実装スライス、既知の罠と対策をまとめたものです。

---

## 1. 確定した設計判断（上位前提＋グリル確定 9 項目）

### 1.1 上位不変条件（[AGENTS.md](../AGENTS.md) / [DESIGN-v0.md](DESIGN-v0.md) 由来）

1. **無改造の標準 `tsc --noEmit` / VS Code で赤波線ゼロ**: 全ファイル `.ts` 統一を厳守し、Stage 4 で追加するテスト API も `@triad/core` の標準 TS 型・メソッドとして提供する。独自構文は追加しない。
2. **`strict` / `rt` の JS エミュレーションを復活させない**:
   - `t.forAll` は `strict`/`rt` 関数やネイティブコンテナ引数についても JS エミュレーションを行わず、既存の C / Wasm バックエンド（`triad test --backend=c|wasm|both`）上で直接実行する。
   - `mutate` の `strict`/`rt` 変異実行は `szigyr` v1 のような JS 単一ビルドではなく、**型付き IR ベースの単一 C ビルド（ランタイム mutant ID スイッチ＋ステップ燃料）** で実行する。
   - `prove` は `szigyr` v1 の 3,374 行の生 AST + `WeakMap` 走査を移植せず、**型付き IR（`IrModule` / `IrFn`）から SMT-LIB2 検証条件（VC）を直接生成する**。
3. **コンパイラ本体へドメイン I/O 権限をハードコードしない**: `szigyr` v1 の `mutate.ts` にあった `FakeFs`/`FakeNet`/`FakeProc`/`FakeDisplay`/`FakeAudio` 等の内蔵参照は持ち込まず、汎用 `Capability` マーカーと基盤権限 4 種（`Alloc`/`Ffi`/`Js`/`Spawn`）＋ `FakeSpawn` のみで分類する。
4. **LSP は抱え込まない**: 本家 `tsgo`/`tsserver` へ委譲し、Stage 4 は **薄い `triad mcp`（stdio JSON-RPC 2.0）のみ** を構築する。
5. **SMT ソルバのフォールバック動作**: 外部 `z3` / `cvc5`（`TRIAD_SMT` で明示指定可）に加え、前身 `szigyr` の `z3-solver@5.4.1`（Wasm）は本環境の Node `v26.13.1` において `evalWasmSmtLib2`（`unsat` / `sat` モデル抽出）と `shutdownSmt()` クリーン終了まで動作検証済みであり、ネイティブソルバ未導入環境のフォールバックとして採用する。
6. **CLI 規約の踏襲**: 終了コード（`0` ok / `1` error・fail / `2` CLI・toolchain error / `70` internal error）と `--json` 純 NDJSON 出力規約（[cli.ts](../packages/compiler/src/cli.ts)）を維持する。

### 1.2 グリルで確定した設計判断（D1–D9）

1. **D1（`forAll` API 形状と `fuzzContracts` 見送り）**: `Test` メソッド **`t.forAll(fn, opts?)`** のみ採用する（フリー関数 `forAll` および `fuzzContracts` は Stage 4 では採用しない）。`t: Test` により `test(...)` 外での誤用は標準 `tsc` 型検査で自然に防げるため、`CORE_PRIMITIVE_NAMES`/`TriadCorePrimitive` 登録・暗黙グローバルフック・Slice 4A 側 C/Wasm `ownReq` 配線は不要とする。不正な `t.forAll` 呼び出し（非インライン関数リテラル、`async` 述語、未注釈パラメータ、非生成可能型パラメータ）には連番 **`E6004`** を割り当てる。
2. **D2（`t.forAll` オプション・`async`・型範囲）**: 省略可能第 2 引数 `opts?: { runs?: number; seed?: number; maxRejections?: number }`（既定: 100 回、最大棄却 1,000 回、固定シード）を受け付け、**同期 `t.forAll` のみ** 先行する（`t.forAllAsync` / `shrinkRawAsync` は先送り）。生成対象型は `i8..f64`・`i64`/`u64`・`boolean`・`string`・`null`/`undefined`・文字列リテラルユニオン・レコード（`exactOptionalPropertyTypes` 下の省略可能 `?` プロパティ含む）・タプル・`Array`/`ReadonlyArray`/`Set`/`Map`・`Result`/タグユニオン・`Vec`/`Ref<Slice>`/`Mut<Slice>`/`OwnedStruct` とする（`TypedArray` は先送り）。
3. **D3（`prove` 対象範囲）**: **単相化済み `strict`/`rt` の `IrFn` 専任** とする。契約付き `managed` 関数は `skipped: "managed"`、呼び出し元のない未実体化ジェネリック `strict`/`rt` 関数は `skipped: "uninstantiated-generic"` として報告し、`managed` 向け AST 検証パスやパラメトリック IR は持たない。
4. **D4（SMT 適用範囲・`build --release` 挙動・`z3-solver` 依存）**: 初版から `szigyr` 同等一式（`T001`/`T002`/`T003`/`T004`/`T005`/`T007`/`T009`/`T010`・コンテナ長・ビット演算一部・`Option`/`Result`/タグユニオン/レコード・正規カウンタ `for` 自動不変条件・関数間契約要約・完全非公開 callee `requires` 除去）を IR 上で実装する。`triad build --release` は `failed`（`exact: true` の実反例あり）義務が 1 件でもあればビルド失敗（終了コード `1`）、`unknown`/`timeout` は安全側（実行時検査を残す）で続行する（`--strict` 指定時は `unknown`/`timeout` も失敗）。`z3-solver@5.4.1` は `packages/compiler/package.json` の **`dependencies`** に同梱する。
5. **D5（`mutate` 対象層・C 最適化・`ffi`/`spawn`・演算子/終了コード）**: `strict`/`rt`（IR ベース単一 C ビルド、`-O1`）＋ `managed`（トップレベル関数＋クラスメソッド、薄い JS 1-build スイッチ）の **両層統合** とする（Slice 4C 内で `4C-1` C 単一ビルド → `4C-2` `managed` JS スイッチの順に実装）。`t.ffi()` および実 `t.spawn()`（`worker_threads`）を使うテストは既定スキップ（`skippedTests`、`FakeSpawn` テストは実行）とする。6 演算子＋`// triad-equivalent[op,...]: reason`＋`--fail-on-survived` オプトイン（既定 `false`）を採用する。
6. **D6（Witness 探索対象範囲）**: **両層対応**（`strict`/`rt` の `deterministic === true` 関数 ＋ 権限を持たない同期 `managed` 関数）とし、戻り値・トラップコードに加え **`Mut<T>` および可変 `Array`/`Map`/`Set` 引数の書き戻し事後スナップショット比較** を行う（`base`/`mutant` に独立した同値入力を供給し、`managed` 側は `base` 2 回実行による決定性ガードと非 `export` 関数向け内部エクスポートエイリアスを用いる）。
7. **D7（キャッシュ保存先）**: プロジェクトローカル **`.triad-cache/{prove,mutate}.json`**（`cacheFile` オプションで上書き可能、読み取り専用ディレクトリ時は無害にスキップ）とし、既存の [.gitignore](../.gitignore#L2) および [package.json](../package.json#L12)（`vitest --exclude '**/.triad-cache/**'`）と揃える。
8. **D8（`triad mcp` のツール集合・オーバーレイ・Resources）**: **7 ツール**（`triad_check`, `triad_query`, `triad_explain`, `triad_test`, `triad_mutate`, `triad_prove`, `triad_build`；`triad_check` に `fix` オプションなし）、インメモリ `content`/`overlays` は **`check` / `query` / `prove` に限定**（`test`/`mutate`/`build` は実ディスク必須）、MCP Resources は **`triad://core-types`** と **`triad://diagnostics`** の 2 本を公開する。
9. **D9（`triad query` 据え置き）**: [query.ts](../packages/compiler/src/query.ts) は変更せず、宣言メタデータ専用の原則（[DESIGN-v0.md §3](DESIGN-v0.md#L59)）を維持する。`rtTrapSites` は `triad prove`（`remainingRtTrapSites`）へ集約し、`mutatable` も追加しない。

---

## 2. 4 本柱のアーキテクチャ設計

### 2.1 Pillar 4A: `t.forAll`（プロパティベーステスト & 同期縮小器）

- **前身 `szigyr` からの移植と再設計**:
  - 決定論 PRNG（`mulberry32`）・境界値優先ジェネレータ・同期縮小器（`shrinkRaw`）・JSON フォーマッタは `szigyr/packages/runtime-js/src/arbitrary.ts`（330 行）を基盤として `@triad/core/internal`（公開 API は `Test.forAll`）へ移植し、TriadScript v0 の `undefined`（`{ k: "opt"; nullish: "null" | "undefined"; of: GenDesc }`）・省略可能プロパティ `?`（`exactOptionalPropertyTypes` 下の未設定／値設定）・`Result<T, E>`・`OwnedStruct` へ拡張する。
  - **API 形状（D1・D2）**: `Test` メソッド `t.forAll(fn, opts?: { runs?: number; seed?: number; maxRejections?: number }): void` とする（既定 `runs = 100`, `maxRejections = 1000`, 固定シード、同期述語のみ）。
  - **型記述子生成（新規 `gendesc.ts`）**: `@triad/core` の `i8..f64` は TS 上では `number`、`i64`/`u64` は `bigint` の型エイリアスであるため、`tsgo` の展開済み `Type` だけでは厳密な数値幅・符号が失われる。`strict-resolve.ts` と同様に AST `TypeNode` とエイリアス定義から `NumType` / レコード（`?` 含む） / タプル / `Array` / `ReadonlyArray` / `Set` / `Map` / `Result` / タグユニオン / `OwnedStruct` / `Vec` / `Slice` / `Ref` / `Mut` を解決して `GenDesc` を構築する。
- **ネイティブコンテナ（`Vec` / `Slice` / `OwnedStruct`）の生成とリークゼロ回収**:
  - TriadScript v0 には JS-backed `Vec` が存在しない。そのため `emit-c-napi.ts` と `wasm-runtime.ts`（テスト／変異ビルド時）に、`GenDesc` からネイティブハンドルを構築する内部フック（例: `Symbol.for("triad.materializeNative")`）を追加し、[test-runner.ts](../packages/compiler/src/test-runner.ts) から `Test` インスタンスへ直接注入する（暗黙のモジュール大域フックは持たない）。
  - `Ref<Slice<T>>` / `Mut<Slice<T>>` 引数にはネイティブ `Vec<T>` を生成して渡す（`Vec<T>` は `@triad/core` で `Slice<T>` を継承し、既存マーシャラで受理済み）。
  - 純 `managed` モジュール（`ir.fns.length === 0`）であってもテスト内でネイティブ型を引数に取る `t.forAll` が存在する場合は、[test-runner.ts:1128-1137](../packages/compiler/src/test-runner.ts#L1128-L1137) の純 JS 短絡条件を `ir.fns.length === 0 && forAllNativeTypes.length === 0` へ拡張し、必要最小限のネイティブ／Wasm ハンドル環境を立ち上げる。
  - 各試行の `finally` で、生成した入力ネイティブハンドルを確実に解放して `live_allocs` / `live_managed_handles` リークゼロと `--backend=both` 差動一致を保つ。なお、所有ハンドルへの `.dispose()` はムーブ後・二重解放後も冪等だが（[emit-c-napi.ts:717-736](../packages/compiler/src/emit-c-napi.ts#L717-L736), [wasm-runtime.ts:1871-1889](../packages/compiler/src/wasm-runtime.ts)）、**親束縛ビュー（`is_view` / `isView`）への `.dispose()` は `T008` をトラップする**（[emit-c-napi.ts:725-728](../packages/compiler/src/emit-c-napi.ts#L725-L728), [wasm-runtime.ts:1874-1876](../packages/compiler/src/wasm-runtime.ts)）ため、4C witness 等の共有解放経路も含め非ビューのみ解放する内部ヘルパ（例: `Symbol.for("triad.disposeIfOwned")`）を経由する。
- **事前条件（`requires`）の扱い**:
  - `t.forAll((...) => { requires(...); ... })` は同期 `managed` インラインラムダであるため、`emit-managed.ts` が先頭 `requires` 文群を JS 述語 `pre` へ抽出して棄却判定できる（`fuzzContracts` を見送ったため、4A で C/Wasm 双方への深さ 1 `ownReq` 配線は不要）。
- **コンパイラ結合点**:
  - `emit-managed.ts` の `TEST_METHOD_ARITY`（[L73-L82](../packages/compiler/src/emit-managed.ts#L73-L82)）へ `forAll`（arity `1..2`）を登録し、`t.forAll(...)` 呼び出しへ `GenDesc[]` リテラル・`pos`・`pre` を自動注入する。
  - `contracts.ts` / `overlay.ts`: **`E6004`**（非インライン関数リテラル、`async` 述語、未注釈パラメータ、非生成可能型パラメータ禁止）を検査し、各呼び出しの `GenDesc[]`・必要ネイティブ型集合・先頭 `requires` 情報を収集する（`test(...)` 外での誤用は `t: Test` の型検査で防ぐため `ast-utils.ts` / `type-analysis.ts` へのプリミティブ追加は不要）。
  - `managed-ownership.ts`（`isSyncExemptCallback` [L363-L391](../packages/compiler/src/managed-ownership.ts#L363-L391)）: 同期 `t.forAll` コールバックでの外側所有ハンドル参照整合。
  - `explain.ts`: `E6004` を登録する。

### 2.2 Pillar 4B: IR ベース SMT `prove` ＋ `build --release` 検査除去

- **設計の核（型付き IR 直結パイプライン）**:
  ```
  checkFilesWithStrict -> lowerCheckedProgramToIr (rawIr: IrModule)
                                │
                                ├─► proveIrModule (smt.ts + prove.ts)
                                │     ├─ 単相化済み strict/rt IrFn ごとに記号実行 -> SMT-LIB2 VC 生成
                                │     ├─ managed 契約は skipped: "managed" / 未実体化ジェネリックは skipped: "uninstantiated-generic"
                                │     ├─ 義務判定: proved / failed (+ counterexample) / unknown / timeout
                                │     ├─ 残存 RT トラップ箇所 (remainingRtTrapSites) を IR から直接抽出
                                │     └─ キャッシュ (.triad-cache/prove.json、cacheFile 上書き可)
                                │
                                └─► applyProvedChecksToIr (--release 時、relativizeIrPaths の前に実行)
                                      ├─ failed (exact: true) が 1 件でもあればビルド失敗 (終了コード 1)
                                      ├─ unknown/timeout は安全に検査を残して続行 (--strict で失敗)
                                      ├─ 証明済み IR ノードの `checked: false` 化
                                      ├─ 証明済み `invariant`/`ensures` および完全非公開の証明済み `requires` の除去
                                      └─ relativizeIrPaths -> emitNodeAddonC / emitWasmBundle ({ trackAllocs: false })
  ```
- **現行 `ir.ts` / `ir-lower.ts` への最小メタデータ追加**:
  - [ir.ts](../packages/compiler/src/ir.ts) は一意 `IrSlotId`・確定 `StrictType`・`IrLoopInvariant`（[L362-L366](../packages/compiler/src/ir.ts#L362-L366)）・`IrEnsures`（[L474-L478](../packages/compiler/src/ir.ts#L474-L478)）・`requires`（[L437](../packages/compiler/src/ir.ts#L437)）を備えているが、Stage 4 で以下を追加する：
    1. **ソース範囲 `IrRange`（start/end）**: 現行 `IrPos`（[L8-L11](../packages/compiler/src/ir.ts#L8-L11)）は `{ line, col }` のみであり、`IrFn` 等には位置情報がない。`ProveObligation.range`（および 4C の `MutantReport.range`）を IR 単体で生成できるよう `IrRange` を保持する。
    2. **契約・コピー文の除去フラグ**: `requires`・`IrLoopInvariant`・`IrEnsures`・`sliceCopyFrom`（[L406-L412](../packages/compiler/src/ir.ts#L406-L412)）に `checked`（`sliceCopyFrom` は長さ一致 `T002` のみ制御し `T013` 重複検査は常時残す）を追加する。
    3. **外部呼出可否メタデータ**: 現行 `IrFn`（[L480-L495](../packages/compiler/src/ir.ts#L480-L495)）には `exported` がなく、`IrModule.fileExports` は非 `export` のトップレベル `strict`/`rt` 関数もすべて含んでおり（[emit-managed.ts:256-303](../packages/compiler/src/emit-managed.ts#L256-L303)）、同ファイル内の `managed` 関数や `test(...)` からも直接呼ばれ得る。`IrFn` へ `externallyCallable`（`export` 済み、同ファイル `managed` 呼出あり、`cfn` 対象、`rtAudioKernel` 対象のいずれかなら `true`）を記録し、**非公開 `requires` 除去は `!externallyCallable` かつ全 `IrFn` 呼出元で証明済みの場合のみ許可**する。
  - 義務アンカーを AST 文字オフセットではなく **安定な IR ノード経路キー** で管理することで、証明結果のキャッシュ復元と `--release` 書き換えが 1 対 1 に対応し、`szigyr` v1 の `indexAnchors` ハックを廃止できる。
- **検証対象義務と SMT モデル（D3・D4）**:
  - **対象範囲**: 単相化済み `strict`/`rt` `IrFn` 専任（契約付き `managed` 関数は `skipped: "managed"`、未実体化ジェネリック `strict`/`rt` 関数は `skipped: "uninstantiated-generic"`）。
  - **義務種別**: `T001`（整数 `+`/`-`/`*`・単項 `-`・符号付き `divTrunc(MIN, -1)`）、`T002`（`sliceGet`/`sliceSet`/`borrowSlice`/`vecSwapRemove`・`sliceCopyFrom` 長さ一致）、`T003`（整数→整数キャスト）、`T004`（呼び出し先 `requires`）、`T005`（関数 `ensures`）、`T007`（整数 `divTrunc`/`rem`/`%` ゼロ除算）、`T009`（`<<`/`>>`/`>>>` シフト量 `0..bits-1`）、`T010`（ループ `invariant` 入口・ステップ後）。
  - **論理とモデル**: 既定 `QF_LIA`、非定数乗算・除算・剰余出現時に `QF_NIA` へ自動昇格。整数ビット幅境界、`boolean`、文字列リテラル／タグ ID、コンテナ長（`Slice`/`Vec`/`ArenaBuf` の `.length`、`Vec.filled`/`borrowSlice`/`arenaAlloc`/`arenaView` での長さ伝搬）、レコード/`OwnedStruct` フィールド、`Option`/`Result`/`taggedUnion` タグ、符号なしビット演算の一部、正規カウンタ `for` ループの自動不変条件合成、呼び出し先関数契約（`requires` 検査 → `ensures` 仮定）をモデル化する。
  - **健全性（false-proved ゼロ）**: 浮動小数・コンテナ要素値読み出し（`sliceGet` の中身）・未モデル化操作（`Pool` ハンドル、`Ring`、`Arena` 世代等）は過近似（`exact: false`）とし、SMT が `sat` を返しても `failed` ではなく `unknown` に降格する。
- **ソルバアダプタ（新規 `smt.ts` + `z3-solver@5.4.1`）**:
  - `szigyr/packages/compiler/src/smt.ts`（408 行）を移植し、環境変数名を `TRIAD_SMT` へ変更。優先順位は `TRIAD_SMT` → `z3` → `cvc5` → `z3-solver@5.4.1`（`packages/compiler/package.json` の `dependencies` に同梱）。
  - `evalWasmSmtLib2` の Emscripten ヒープコピー回避と、`cli.ts` / MCP ワーカー `finally` での `shutdownSmt()`（`killThreads`）を必須組み込みとする。
- **現行 `emit-c-core.ts` / `emit-c-{napi,wasm}.ts` / `build-*.ts` の未配線箇所の補完**:
  - 現在 `emit-c-core.ts` で `checked: false` が未配線となっている `un` `-`（[L630-L636](../packages/compiler/src/emit-c-core.ts#L630-L636)）、`cast`（[L682-L692](../packages/compiler/src/emit-c-core.ts#L682-L692)）、`divTrunc`/`rem`/`%`/`<<`/`>>`/`>>>`（[L1788-L1799](../packages/compiler/src/emit-c-core.ts)）、`sliceCopyFrom`（[L2133-L2153](../packages/compiler/src/emit-c-core.ts)）へ、C11 UB を踏まない unchecked 経路を実装する（詳細は §4 #1）。
  - `emitNodeAddonC`（[emit-c-napi.ts:3939-3941](../packages/compiler/src/emit-c-napi.ts)）と `emitWasmBundle`（[emit-c-wasm.ts:99-101](../packages/compiler/src/emit-c-wasm.ts#L99-L101)）へ `{ trackAllocs?: boolean }` オプションを追加する（現在 `wasm-build.ts` には `extraCflags` がなく、出力 C ソース側で `#define TRIAD_TRACK_ALLOCS 0` を切り替える方が C / Wasm 両方の内容ハッシュキャッシュにも自動反映される）。
  - `buildProject`（[build-node.ts](../packages/compiler/src/build-node.ts), [build-browser.ts](../packages/compiler/src/build-browser.ts)）へ `release?: boolean`, `strict?: boolean`, `proveCache?: boolean`, `proveCacheFile?: string`, `proveTimeoutMs?: number` を追加し、`--release` ビルド時は `relativizeIrPaths` の前に `proveIrModule`＋`applyProvedChecksToIr` を適用し、`trackAllocs: false` で C/Wasm を生成する。
- **CLI**: `triad prove [--all] [--no-cache] [--strict] [--timeout=<ms>] [--json] <file...>`、`triad build --release [--strict] [--no-cache] [--timeout=<ms>] ...`。

### 2.3 Pillar 4C: 単一 C ビルド＋JS 統合 `mutate` ＋ witness 探索

- **2 段階実装（4C-1 C 単一ビルド → 4C-2 `managed` JS スイッチ）**:
  - **`4C-1`（`strict`/`rt` IR ベース単一 C ビルド、`-O1`）**: `strict`/`rt` 関数群を **1 回の C コンパイル**（`-DTRIAD_MUTATE=1 -O1` 付き `.node` アドオン）でビルドし、ランタイムの `ctx->mut_active_id` 切替だけで全 mutant を高速実行する。
  - **`4C-2`（`managed` 薄い JS 1-build スイッチ）**: `emit-managed.ts` にトップレベル `managed` 関数およびクラスメソッド向けの 1-build 変異スイッチ＋ステップ燃料（C 側 `TriadCtx` と同一 mutant ID 空間・到達記録を共有）を追加し、1 回の `triad mutate` で全層を統合実行する。なお、`E5002` はトップレベル `let` を禁止するが可変コンテナを束縛するトップレベル `const`（`const m = new Map()` 等）は許容するため、mutant 間での状態持ち越しリスクに留意し、witness 側では決定性ガードで偽陽性を防ぐ。
- **`TriadCtx` 拡張（`#if defined(TRIAD_MUTATE) && TRIAD_MUTATE` 下のみ、通常／リリースビルドへの影響ゼロ）**:
  - `int32_t mut_active_id;`（`0` = ベースライン、`> 0` = 該当 mutant 有効；`ctx->cleanup_depth > 0` の間は無効化）
  - `uint64_t mut_steps; uint64_t mut_step_limit;`（ループバックエッジおよび関数入口でインクリメントし、超過時は内部トラップコード `TRIAD_TRAP_MUT_TIMEOUT = 100` を立てて既存の `goto __triad_cleanup` 平坦 Drop 巻き戻しへ合流）
  - `bool mut_recording;` ＋ コンパイル時定数 `TRIAD_MUT_FN_COUNT` / `TRIAD_MUT_COUNT` でサイズ決定した到達ビットセット `mut_reached_fns` / `mut_reached_mutants`（`m = 0` ベースライン実行時に O(1) 記録）
  - `int32_t mut_watch_fn; uint32_t mut_watch_depth;`（4C witness 探索時に対象 `strict`/`rt` 関数自身の深さ 1 `requires` 違反を内部トラップコード `TRIAD_TRAP_OWN_REQ = 101` として識別）
- **非 `Trap` 例外チャネル（`t.traps` 誤分類の防止）**:
  - `triad_napi_throw_trap`（[emit-c-napi.ts:500-555](../packages/compiler/src/emit-c-napi.ts#L500-L555)）は通常すべての `trap_code` を `"T%03d"` として `nctx->trap_fn_ref`（`new Trap(...)`）へ渡すため、そのままではテスト内の `t.traps(...)` / `t.trapsAsync(...)`（[packages/core/src/internal.ts:1250-1296](../packages/core/src/internal.ts)）が `TRIAD_TRAP_MUT_TIMEOUT` を捕捉して `TestFailure`（`killed`）へ誤変換してしまう。
  - `TRIAD_MUTATE` 下では `triad_napi_throw_trap` が `TRIAD_TRAP_MUT_TIMEOUT` / `TRIAD_TRAP_OWN_REQ` を `trap_fn_ref` の手前で横取りし、`Trap` でも `TestFailure` でもない専用 JS エラー（`StepLimitReached` / `OwnRequiresError`）を送出するコールバックを呼び出すことで、`t.traps` / `t.trapsAsync` / `capturing` をすり抜けて `mutate` ハーネスへ正確に到達させる。
- **Node-API 制御シンボルと mutant 間状態隔離**:
  - `Symbol.for("triad.mutControl")` 等で JS 側オーケストレータから `arm(mId, stepLimit, recording, watchFn)` / `readReached()` を呼び出す。
  - `dlopen` は 1 回のみとしつつ、mutant 実行ごとに独立した `addon.createInstance(...)`（または未解放ハンドル／`TriadTrapBus`／カウンタ完全リセット）を用いることで、kill・timeout 時に途中中断した mutant の未解放ハンドルやトラップバス状態が次 mutant の `live_allocs` / `t.allocStats()` へ漏洩するのを防ぐ。
- **6 種の変異演算子（IR / `emit-managed.ts` 生成）と C11 メモリ安全不変条件**:
  1. 算術演算子置換（`+ ↔ -`, `* → +`, `wrapAdd ↔ wrapSub`, `wrapMul → wrapAdd`；チェック付き演算のオーバーフロー検査を維持）
  2. 比較演算子置換（`< ↔ <=`, `> ↔ >=`, `=== ↔ !==`）
  3. 論理演算子置換（`&& ↔ ||`；短絡評価を維持）
  4. `if` 条件反転（`cond → !cond`）
  5. リテラル置換（数値 `0 → 1` / 非 `0 → 0`、`true ↔ false`）
  6. 式文・副作用文の削除（生存時 `deadCode: true`）
  - **必須の安全除外（C11 UB・メモリリーク防止、単なる等価最適化ではない）**:
    - **型絞り込みガードの保護**: `emit-c-core.ts` の `optionUnwrap` / `resultUnwrapOk` / `resultUnwrapErr` / `taggedFieldGet`（[emit-c-core.ts:867-987](../packages/compiler/src/emit-c-core.ts#L867-L987)）は検証済み前提で C `union` メンバを無検査直読みする。これらを支配する `if` 条件やタグ比較（`optionIsSome`/`resultIsOk`/`taggedKind`）は**決して反転・変異しない**（違反すると `Result<Vec<T>, E>` 等で非アクティブ union 読出による C11 UB / SEGFAULT を起こす）。
    - **所有ムーブ・Drop・契約の保護**: 式文・代入削除（演算子 6）は `drop`/`dropField`/`resourceDrop`/`resourceInit`/`requires`/`let` および所有スロットの `move(...)` を含む文を**決して削除しない**（通常 `return` は `s.drops` のみ解放する [emit-c-core.ts:2366](../packages/compiler/src/emit-c-core.ts) ため、`move` 含有文の削除はネイティブメモリリークを起こす）。また `requires`/`invariant`/`ensures` 契約式自体は仕様であり変異対象外とする。
  - **等価変異の低減とソース範囲**:
    - 静的スキップ（`Vec.create` 容量ヒント、`for` の `step` 内定数の `0` 化、直後に必ず上書きされる `let` 初期化リテラル、等価境界比較等）。
    - `ir.ts` / `ir-lower.ts` で変異対象ノード（`lit`, `if`, `expr`, `assign`, `fieldAssign`, `bin`, `un` 等）へ `IrRange` を付与し、`MutantReport.range` と明示抑制コメント `// triad-equivalent[op,...]: reason`（行末または直前行）の行照合を IR 単体で完結させる。
- **実行フロー・スキップ規則・タイムアウト・キャッシュ（D5・D7）**:
  1. `t.ffi()` または実 `t.spawn()`（`worker_threads`）を使うテストは既定スキップ（`skippedTests`、`FakeSpawn` テストは実行）。
  2. ベースライン（`m = 0`）で実行対象テストを 1 回実行し、失敗すれば `baselineFailure` で即終了（終了コード `1`）。各テストの到達関数・到達 mutant ID・ベースラインステップ数 `S`・所要時間 `T` を記録。
  3. 対象関数ごとに diff キャッシュ（`.triad-cache/mutate.json`、`cacheFile` 上書き可、読取専用ディレクトリ時はスキップ）を照合。ヒット時は即返却。
  4. 未キャッシュ mutant ごとに「該当 mutant に到達するテスト」だけを最速順に実行。ステップ上限 `max(S * 8 + 1000, 2000)`・非同期タイムアウト上限超過は `timeout` 扱い。
- **Witness 探索（両層対象＋`Mut<T>`／可変引数書き戻し比較、D6）**:
  - 生存した **`strict`/`rt` の決定的（`deterministic === true`）関数および権限を持たない同期 `managed` 関数** に対し、4A の `arbitrary.ts` + `gendesc.ts` + ネイティブ materializer を流用して `m = 0` と `m = id` へ独立した同値入力を供給し、挙動差（戻り値・トラップコード・**`Mut<T>` および可変 `Array`/`Map`/`Set` 引数の書き戻し事後スナップショット差分**）が出る入力を探索・縮小して `{ args, base, mutant }` として報告する。
  - 非 `export` の `managed` 関数にもテスト/変異ビルド用内部エクスポートエイリアス（例: `__triad_mut_fn_N`）を付与し、`managed` 関数については可変トップレベル `const` コンテナ等による非決定性を偽 witness として出力しないよう **`base` を 2 回実行して一致する場合のみ差分採用する決定性ガード** を入れる。
  - TriadScript v0 の `deepEq` は `NATIVE_HANDLE_SYMBOL` 付きハンドルを参照同一性 `===` で比較し（[packages/core/src/internal.ts:872](../packages/core/src/internal.ts)）、`OwnedStruct` フィールドも非列挙プロトタイプ getter である。そのため witness 比較の `snapshot(v, desc)` / `formatJsonVal(v, desc)` は **`GenDesc`/`StrictType` 駆動で構造スナップショット**（`Vec`/`Slice` は `.length`/`.get(i)`、`OwnedStruct` は定義フィールド `f.n` を読出）を取ってから、所有ハンドル（非ビュー）を `finally` で確実に解放する。
- **CLI**: `triad mutate [--all] [--no-cache] [--fail-on-survived] [--json] <file...>`。

### 2.4 Pillar 4D: 薄い `triad mcp`（Stdio JSON-RPC 2.0 サーバ）

- **設計方針（D8）**:
  - 外部 MCP SDK 依存を増やさず、`szigyr/packages/compiler/src/mcp.ts`（782 行）の軽量設計をベースに **自前 newline-delimited stdio JSON-RPC 2.0**（16 MiB 行サイズ上限・graceful shutdown・`structuredContent` 返却）として実装する。
  - **7 ツール**: `triad_check`（`fix` オプションなし）・`triad_query`・`triad_explain`・`triad_test`・`triad_mutate`・`triad_prove`・`triad_build`。
  - **2 MCP Resources**: `triad://core-types`（`@triad/core/src/index.ts`）・`triad://diagnostics`（`explain.ts` 全カタログ）を `resources/list` / `resources/read` で公開する。
- **2 プロセス構成（高速応答＋隔離保護）**:
  - **親プロセス（常駐 `TsHostSession`）**: `triad_check` / `triad_query` / `triad_explain` および `resources/*` をインプロセスで数十 ms 応答。
  - **隔離ワーカー子プロセス（`McpWorker`, IPC + `detached` プロセスグループ）**: `triad_test` / `triad_mutate` / `triad_prove` / `triad_build` を直列キュー実行。子プロセス `stdout` を破棄して JSON-RPC ストリーム汚染を完全に防ぎ、`timeoutMs` 超過時はプロセスグループ `-pid` ごと `SIGKILL` して再起動、終了時は `shutdownSmt()` と `session.close()` を確実に実行する。
- **`TsHostSession` への未保存バッファオーバーレイ追加（`check`/`query`/`prove` 限定、`tsgo` スパイク検証済み）**:
  - [ts-host.ts:978-990](../packages/compiler/src/ts-host.ts#L978-L990) の `FileSystem` フックを拡張し、`TsHostSession` へ `setOverlays(map)` / `clearOverlays(paths)` を追加する（`test`/`mutate`/`build` はオーバーレイ非対応・実ディスク専用と明示）。
  - 本環境 `typescript@7.0.2`（`tsgo`）での実機スパイクの結果、以下 4 点が必須と判明している：
    1. **仮想 `tsconfig` とユーザオーバーレイのマップ分離**: 現行 [ts-host.ts:1244-1247](../packages/compiler/src/ts-host.ts#L1244-L1247) は `virtualFiles.has(cfgPath)` で `validateTsConfig` をスキップしているため、ユーザオーバーレイを別 `Map`（`userOverlays`）に分離し、`tsconfig.json` 上書き時に `E7003` 検証が抜けないようにする。
    2. **`FileSystem.getAccessibleEntries` の実装**: 実ディスク上の既存ファイル上書きは `readFile` + `fileExists` + `clearSourceFileCache()` + `updateSnapshot({ fileChanges })` だけで反映されるが、**実ディスクに未保存の新規ファイル**を実 `tsconfig.json`（`include` glob）配下へオーバーレイする場合は `getAccessibleEntries` がないと `tsgo` が `NO_SF`（未検出）を返す。`getAccessibleEntries` で実ディレクトリ項目と `userOverlays` の該当ディレクトリ項目をマージすることで新規ファイル検出・削除とも正常動作することを確認済み。
    3. **`ts-host.ts` 内の直接 `node:fs` 参照のオーバーレイ対応**: `discoverVirtualCDeclFiles`（[ts-host.ts:905-975](../packages/compiler/src/ts-host.ts#L905-L975)）、`openForFiles` の新規ファイル判定（[L1099](../packages/compiler/src/ts-host.ts#L1099)）、`invalidateFiles` の削除判定（[L1278](../packages/compiler/src/ts-host.ts#L1278)）が `readFileSync`/`existsSync` を直接呼んでいるため、`userOverlays` を優先参照する共通ヘルパへ統一する。
    4. **複数ファイル `prove` の import グラフ解決**: `collectLocalTsGraph` が使う `resolveLocalSpecifier`（[test-runner.ts:160-189](../packages/compiler/src/test-runner.ts#L160-L189)）も `existsSync` 直接呼び出しのため、`session` のオーバーレイ集合を参照できるようオプション拡張する。
- **CLI**: `triad mcp`（位置引数・他フラグ不可、`cli.ts` へ追加）。

---

## 3. 段階的実装フェーズ（4 スライス: 4A → 4B → 4C → 4D）

4A（`arbitrary.ts` / `gendesc.ts` / ネイティブ materializer）は 4C の witness 探索の直接基盤であり、4D（`mcp`）は 4A–4C の全コマンドを統合するため、以下の順序が依存関係最小となる（4B と 4C は 4A 完了後に独立着手順替え可能）。

| スライス | スコープ | 主な変更・新規ファイル | 完了条件・検証 |
| --- | --- | --- | --- |
| **Slice 4A** | `t.forAll` / `GenDesc` / ネイティブ Materializer | `packages/core/src/{index.ts,internal.ts}`＋*(新規)* `arbitrary.ts`、*(新規)* `packages/compiler/src/gendesc.ts`、`contracts.ts`、`overlay.ts`、`managed-ownership.ts`、`emit-managed.ts`（`TEST_METHOD_ARITY` + メタデータ注入）、`emit-c-napi.ts`、`emit-c-wasm.ts`、`wasm-runtime.ts`、`test-runner.ts`（`Test` 注入・純 `managed` + ネイティブ型 `t.forAll` 起動含む）、`explain.ts`（`E6004`） | 無改造 `tsc --noEmit` 赤波線ゼロ（`test(...)` 外の誤用防止含む）、`E6004` 診断、`{ runs?, seed?, maxRejections? }`・省略可能 `?`・プリミティブ・`i64`/`u64`・`T\|undefined`・`Result`・`Vec`/`Ref<Slice>`/`Mut<Slice>`/`OwnedStruct` に対する同期縮小反例＋非ビュー限定解放＋`--backend=both` 差動一致＋リークゼロ（`live_allocs === 0`） |
| **Slice 4B** | `smt.ts` + IR ベース `prove` + `build --release` | `packages/compiler/package.json`（`dependencies` に `z3-solver`）、*(新規)* `smt.ts`、`prove.ts`、`ir.ts`（`IrRange`・契約/`sliceCopyFrom` `checked`・`externallyCallable`）、`ir-lower.ts`、`emit-c-core.ts`（`checked: false` 全配線）、`emit-c-types.ts`、`emit-c-napi.ts`・`emit-c-wasm.ts`（`trackAllocs` オプション）、`build-node.ts`、`build-browser.ts`、`cli.ts`（`prove`・`build --release`・`--strict`） | `z3-solver@5.4.1`（Node `v26.13.1`）での `T001`/`T002`/`T003`/`T004`/`T005`/`T007`/`T009`/`T010` 証明＆反例モデル、`managed` / 未実体化ジェネリックの `skipped` 報告、`exact: false` 非誤証明、`externallyCallable` な非公開 `requires` の保持、符号付き `rem(MIN,-1)=0` / `shr` の UB ゼロ、正規カウンタ `for` 自動不変条件、`remainingRtTrapSites` 出力、`build --release`（Node C/Wasm & Browser Wasm）での `failed` 失敗（`unknown`/`timeout` は検査維持続行、`--strict` 時失敗）＆ `TRIAD_TRACK_ALLOCS=0`＋ASan/UBSan 検証、`.triad-cache/prove.json` キャッシュ、`shutdownSmt()` によるハングなし終了 |
| **Slice 4C** | 単一 C ビルド＋JS 統合 `mutate` ＋ witness 探索 | *(新規)* `packages/compiler/src/mutate.ts`、`ir.ts`・`ir-lower.ts`（変異ノード `IrRange`）、`emit-c-types.ts`（`TRIAD_MUTATE` 下の `TriadCtx` 拡張・コンパイル時サイズ決定ビットセット）、`emit-c-core.ts`（IR 6 演算子スイッチ・安全除外・燃料チェック・`Resource` 両 cleanup 猶予）、`emit-c-napi.ts`（`mutControl`・非 `Trap` タイムアウト／`ownReq` コールバック）、`emit-managed.ts`（`4C-2`: `managed` 薄い JS 1-build スイッチ＋燃料＋witness 用内部エイリアス）、`cli.ts`（`mutate`） | `4C-1`（`-O1` 単一 C ビルド 1 回で全 `strict`/`rt` mutant 実行）→ `4C-2`（`managed` JS スイッチ統合）、`t.ffi()`/実 `t.spawn()` スキップ＆`FakeSpawn` 実行、到達フィルタ・`t.traps` 内無限ループ変異が `killed` ではなく `timeout` になること、型絞り込みガード非変異・`move` 含有文非削除＆ASan/UBSan/LSan リークゼロ（`Resource` 巻き戻し含む）、`.triad-cache/mutate.json` キャッシュヒット、`// triad-equivalent` 抑制、両層 witness（`Mut<T>`/可変引数書き戻し差分＋`managed` `base` 2 回決定性ガード＋ネイティブハンドル構造スナップショット）、`--fail-on-survived` 終了コード |
| **Slice 4D** | 薄い `triad mcp` サーバ | `ts-host.ts`（`userOverlays` 分離・`getAccessibleEntries`・`setOverlays`/`clearOverlays`・直接 fs 参照の統合）、`test-runner.ts`（`resolveLocalSpecifier` オーバーレイ対応）、*(新規)* `packages/compiler/src/mcp.ts`、`cli.ts`（`mcp`）、`index.ts` | stdio JSON-RPC 2.0 往復（`initialize`/`tools/list`/`tools/call` 7 ツール [`fix` なし]、`resources/list`/`resources/read` 2 本 `triad://core-types` & `triad://diagnostics`）、既存ファイル・未保存新規ファイル双方の `content`/`overlays` 検査（`check`/`query`/`prove` 限定、`tsconfig.json` `E7003` 維持含む）、ワーカータイムアウト時プロセスグループ強制終了＆次リクエスト復帰、子 `stdout` 非汚染、EOF/`SIGTERM` での `shutdownSmt()` クリーン終了 |

---

## 4. 現行コード照合・スパイクで特定した既知の罠と対策

Stage 3 完了時点の実コード・`szigyr` v1 資産・実機スパイクを照合して特定した具体的な罠を、実装着手前の不変条件として記録します。

1. **`emit-c-core.ts` の `checked: false` 未配線と符号付き `rem`/`shr`/`sliceCopyFrom` の C11 UB 罠**:
   - `sliceGet`/`sliceSet`/`borrowSlice`/`vecSwapRemove` と `bin` `+`/`-`/`*` はすでに `checked` を参照しているが、`un` `-`（[emit-c-core.ts:630-636](../packages/compiler/src/emit-c-core.ts#L630-L636)）、`cast`（[L682-L692](../packages/compiler/src/emit-c-core.ts#L682-L692)）、`divTrunc`/`rem`/`%`/`<<`/`>>`/`>>>`（[L1788-L1799](../packages/compiler/src/emit-c-core.ts)）、`sliceCopyFrom`（[L2133-L2153](../packages/compiler/src/emit-c-core.ts)）は常時チェック付きヘルパを呼んでいる。
   - **対策**: Slice 4B で unchecked 経路を追加する際、以下の C11 UB / 意味論要件を厳守する：
     - 符号付き `divTrunc`: `b != 0`（`T007`）と `!(a == MIN && b == -1)`（`T001`）の**両方**が証明された場合のみ生 `a / b` 化。
     - 符号付き `rem`/`%`: TriadScript では `rem(MIN, -1) === 0`（`T001` なし）だが、C11 の `MIN % -1` は UB（x86-64 で `SIGFPE`）のため、`T007` のみ証明された unchecked `rem` では `if (a == MIN && b == -1) return 0;`（[emit-c-types.ts:892](../packages/compiler/src/emit-c-types.ts#L892)）を維持し、`!(a == MIN && b == -1)` も証明された場合のみ生 `a % b` に落とす。
     - 符号付き `<<`/`>>`・単項 `-`: シフト範囲外 `T009` 除去後も符号付き `<<` と算術右シフト `>>`（[emit-c-types.ts:895-905](../packages/compiler/src/emit-c-types.ts#L895-L905)）は符号なし変換経由の定義済み演算を維持する。
     - `sliceCopyFrom`: `T002`（`dst.len != src.len`）証明時でも `T013` 重複検査（[emit-c-types.ts:1615-1618](../packages/compiler/src/emit-c-types.ts#L1615-L1618)）と `emitTrapCheck` は残す。
2. **非公開 `requires` 除去における `managed` / `cfn` / `rtAudioKernel` 経由の健全性穴**:
   - `emit-managed.ts`（[L256-L303](../packages/compiler/src/emit-managed.ts#L256-L303)）は `export` の有無によらず全トップレベル単相 `strict`/`rt` 関数を `managed` JS ブリッジへ公開し、現行 `IrFn`（[ir.ts:480-495](../packages/compiler/src/ir.ts#L480-L495)）には `exported` / `managedCalled` フラグがない。
   - **対策**: `IrFn` へ `externallyCallable` を記録し、`export` なし・`managedCallTargets` 非該当・`cfnWrappers` 非該当・`rtAudioKernels` 非該当かつ全 `IrFn` 呼出元で証明済みの関数のみ `requires` を除去可能とする。
3. **`build --release` の `TRIAD_TRACK_ALLOCS=0`（Wasm 経路欠落）と `relativizeIrPaths` の順序**:
   - `emit-c-napi.ts:3939` と `emit-c-wasm.ts:99` はいずれも `#ifndef TRIAD_TRACK_ALLOCS / #define TRIAD_TRACK_ALLOCS 1` を出力し、`wasm-build.ts` には `extraCflags` がない。また `build-node.ts:354` / `build-browser.ts:444` の `relativizeIrPaths` 後に `prove` を走らせるとキャッシュキー・診断パスが相対化で崩れる。
   - **対策**: `proveIrModule`＋`applyProvedChecksToIr` は必ず `relativizeIrPaths` の**前**に `rawIr` へ適用し、`emitNodeAddonC` / `emitWasmBundle` の `{ trackAllocs: !release }` オプションで C/Wasm 双方のソースとキャッシュハッシュを統一制御する。
4. **`mutate` の `TRIAD_TRAP_MUT_TIMEOUT` / `OwnRequires` が `t.traps` に呑み込まれる罠**:
   - `triad_napi_throw_trap`（[emit-c-napi.ts:500-555](../packages/compiler/src/emit-c-napi.ts#L500-L555)）は任意の `trap_code` を `"T%03d"` として `trap_fn_ref`（`new Trap(...)`）で送出するため、`t.traps(...)` / `t.trapsAsync(...)`（[packages/core/src/internal.ts:1250-1296](../packages/core/src/internal.ts)）が無限ループタイムアウトを `Trap("T100")` として捕捉し `TestFailure`（`killed`）へ誤変換する。
   - **対策**: `TRIAD_MUTATE` 時は `triad_napi_throw_trap` の先頭で `TRIAD_TRAP_MUT_TIMEOUT` / `TRIAD_TRAP_OWN_REQ` を横取りし、非 `Trap`・非 `TestFailure` の専用 JS 例外コールバックを送出する。
5. **単一 C ビルド `mutate` における型絞り込みガード変異 UB と `move` 削除リーク**:
   - `emit-c-core.ts:867-987` の `optionUnwrap` / `resultUnwrapOk` / `resultUnwrapErr` / `taggedFieldGet` は無検査で C `union` を直読みするため、型絞り込み `if`/比較の反転は C11 UB / SEGFAULT を起こす。また通常 `return`（[emit-c-core.ts:2366](../packages/compiler/src/emit-c-core.ts)）は `s.drops` のみ解放するため、所有 `move(...)` を含む文の削除はネイティブリークを起こす。
   - **対策**: これらを等価最適化ではなく**必須の安全除外規則**として変異生成段階で一律スキップする（`4C-2` `managed` JS スイッチでも同様に所有ハンドル境界・契約式を除外）。
6. **単一 C ビルド `mutate` のタイムアウト巻き戻しと `Resource` cleanup 競合、および mutant 間状態隔離**:
   - `Resource` cleanup は通常終了の `resourceDrop`（[emit-c-core.ts:1828-1840](../packages/compiler/src/emit-c-core.ts)）とトラップ巻き戻しの `__triad_cleanup`（[L2462-L2491](../packages/compiler/src/emit-c-core.ts)）の 2 箇所にある。燃料超過直後に cleanup へ入ると再超過で C 資源がリークし得る。また 1 インスタンスを全 mutant で使い回すと途中失敗時の未解放ハンドル・`TriadTrapBus`・`allocStats` が次 mutant へ漏れる。さらに `4C-2` `managed` 層では `E5002` が許容する可変トップレベル `const` コンテナ（`const m = new Map()` 等）が mutant 間で状態を持ち越し得る。
   - **対策**: `cleanup_depth == 0u` 遷移時の両箇所で `mut_step_limit` を退避して有界猶予を与え、`cleanup_depth > 0` の間は変異スイッチを無効化する。また mutant ごとに独立した `addon.createInstance(...)`（または完全リセット）で隔離し、`mut_reached_*` ビットセットは `TRIAD_MUT_FN_COUNT`/`TRIAD_MUT_COUNT` でサイズ決定する。`managed` witness では `base` 2 回実行の決定性ガードにより非決定的な状態持ち越し由来の偽 witness を排除する。
7. **`tsgo` 型エイリアス展開による `NumType` 消失（`t.forAll` / witness）と `strict` 関数 `requires` の扱い**:
   - `@triad/core` で `i8..f64` は `number`、`i64`/`u64` は `bigint` のエイリアスのため、`host.getTypeAtLocation()` は幅・符号を保持しない。また 4C の witness 探索で `strict`/`rt` 関数を呼ぶ際、先頭 `requires` は `strict` 専用プリミティブを含み得るため JS `pre` へ抽出できない。
   - **対策**: `gendesc.ts` は `strict-resolve.ts` 同様に AST `TypeNode` とエイリアス定義から `NumType` を決定する。`t.forAll` の `managed` インラインラムダ内 `requires` は `emit-managed.ts` で JS 述語 `pre` へ抽出し、4C witness で `strict`/`rt` 関数を直接実行するときはネイティブ側深さ 1 `ownReq`（`TRIAD_TRAP_OWN_REQ`）で入力棄却する。
8. **`t.forAll` / witness の未登録 `HandleClass`・純 `managed` 起動・親束縛ビュー `T008`・`deepEq` 同一性比較**:
   - (a) `sum(s: Ref<Slice<i32>>)` のみのモジュールでは `Vec<i32>` の `HandleClass` が未登録になり得る。(b) 純 `managed` ファイル（`ir.fns.length === 0`）でネイティブ型 `t.forAll` を書くと [test-runner.ts:1129](../packages/compiler/src/test-runner.ts#L1129) がネイティブ環境を起動しない。(c) 親束縛ビューへの `.dispose()` は `T008` を投げる（[emit-c-napi.ts:725-728](../packages/compiler/src/emit-c-napi.ts#L725-L728), [wasm-runtime.ts:1874-1876](../packages/compiler/src/wasm-runtime.ts)）。(d) `deepEq` は `NATIVE_HANDLE_SYMBOL` を `===` で比較し（[packages/core/src/internal.ts:872](../packages/core/src/internal.ts)）、`OwnedStruct` フィールドは非列挙 getter のため、witness の `base` vs `mutant` 比較に素の `deepEq`/`Object.entries` は使えない。
   - **対策**: 必要 `Vec<T>`/`OwnedStruct<T>` 型を `CTypeRegistry`/`NapiRegistry`/`WasmSchemaBuilder` へ事前登録し、`test-runner.ts` で `forAllNativeTypes.length > 0` を判定条件に加え、解放は非ビュー限定の内部ヘルパ（`disposeIfOwned`）経由で行う。witness 比較は `GenDesc`/`StrictType` 駆動で事前入力のクローン・事後書き戻しスナップショット（`Vec`/`Slice` は `.length`/`.get(i)`、`OwnedStruct` は定義フィールド `f.n`）を取得してから安全解放する。
9. **`z3-solver@5.4.1` Wasm の Emscripten スタック競合と終了ハング**:
   - `z3-solver@5.4.1` の `Z3.eval_smtlib2_string` を直呼びすると、`ccall` の C スタック復元と非同期 pthread 読取が競合する。また終了時に Emscripten pthread を停止しないと Node プロセスが終了しない。
   - **対策**: `szigyr/packages/compiler/src/smt.ts` の `_malloc` + `HEAPU8.set` + `_async_Z3_eval_smtlib2_string` + `_free` パターンと `shutdownSmt()`（`killThreads(em)`）をそのまま移植し、`cli.ts`・テスト・MCP ワーカーの `finally` で必ず呼ぶ（Node `v26.13.1` で動作＋正常終了を実測確認済み）。
10. **`prove` の健全性（false-proved ゼロ）と `sat` 降格**:
    - 未モデル化要素（浮動小数・`sliceGet` 値・`Pool`/`Ring` 等）に依存する義務で SMT が `sat` を返した場合、それは過近似による偽反例であり `failed` にしてはならない。
    - **対策**: 各 `TermVal` / `CondVal` / `State` に `exact` フラグを伝搬させ、`exact === false` の `sat` は必ず `unknown` へ降格する。`--release` で除去してよいのは全経路で `proved` となった義務のみとし、`failed`（`exact: true`）があればビルドを失敗させる。
11. **`TsHostSession` オーバーレイの `tsgo` 新規ファイル未検出・`validateTsConfig` 誤スキップ・直接 `node:fs` 参照**:
    - 本環境 `typescript@7.0.2` スパイクで、`readFile`+`fileExists` のみでは実 `tsconfig.json` 配下の未保存新規ファイルが `NO_SF` になること、`getAccessibleEntries` 追加で解決することを確認済み。また `virtualFiles` を仮想 `tsconfig` と共用すると `tsconfig.json` オーバーレイ時に `E7003` 検査（[ts-host.ts:1245](../packages/compiler/src/ts-host.ts#L1245)）が抜ける。さらに `ts-host.ts`（[L905-L975](../packages/compiler/src/ts-host.ts#L905-L975), [L1099](../packages/compiler/src/ts-host.ts#L1099), [L1278](../packages/compiler/src/ts-host.ts#L1278)）と `resolveLocalSpecifier`（[test-runner.ts:160-189](../packages/compiler/src/test-runner.ts#L160-L189)）が直接 `node:fs` を参照している。
    - **対策**: `userOverlays` を分離し、`getAccessibleEntries` を実装し、上記直接 fs 参照をオーバーレイ優先ヘルパへ統一する。加えて実ディスク必須ツール（`test`/`mutate`/`build`）はオーバーレイ対応ツール（`check`/`query`/`prove`）と明確に分離し、黙ってディスク旧版を実行しない。
12. **`triad mcp` の JSON-RPC ストリーム保護**:
    - ネイティブアドオンやユーザコードが `stdout` へ書き出すと stdio JSON-RPC フレーミングが破壊される。また無限ループやネイティブクラッシュが親 MCP サーバを巻き込むとクライアント接続が切れる。
    - **対策**: 実行・ビルド系ツール（`test`/`mutate`/`prove`/`build`）は必ず `McpWorker` 子プロセス（`stdio: ["ignore", "pipe", "pipe", "ipc"]`, `stdout` 破棄, `detached` プロセスグループ単位の `SIGKILL`）へ隔離する。

---

## 5. Stage 4 で意図的に先送りするもの

- `triad run`・`triad build --mode=app`・MCP `triad_run` ツール → **Stage 5**（`@triad/std` 整備と同時）
- `@triad/std`（`Fs`/`Net`/`Proc`/`Clock`/`Random`/`Log`/`Fake*`）・`@triad/display`・`@triad/audio`・`OwnedCell<T>` → **Stage 5**
- `FixedArray<T, N>` / `SmallVec<T, N>` → **Stage 3.5 以降**（導入後に `GenDesc` と SMT 固定長モデルを接続）
- グリルで先送りを確定した機能群:
  - `t.fuzzContracts(fn)` / フリー関数 `forAll(fn)`（D1）
  - `t.forAllAsync(fn)` / 非同期縮小器（D2）
  - `TypedArray` ジェネレータ（D2）
  - `managed` 契約関数の静的 `prove`・未実体化ジェネリック `strict`/`rt` 関数のパラメトリック `prove`（D3）
  - MCP `triad_check --fix`・`test`/`mutate` の一時ディレクトリ投影オーバーレイ（D8）
  - `query.ts` への `mutatable` / `rtTrapSites` 追加（D9）
- `triad lsp` / VS Code 拡張 → **不採用**（本家 `tsgo`/`tsserver` へ委譲、[AGENTS.md §2](../AGENTS.md)）
- `--watch` モード、浮動小数ビット正確 SMT（`QF_FP`）、配列要素全称量化理論（`QF_AUFLIA`）、`mutate --backend=wasm` → **実需に応じて Stage 5 以降**
