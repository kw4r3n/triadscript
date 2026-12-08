# TriadScript リファクタリング＆コード削減計画（Stage 4.5）

作成日: 2026-11-30  
ステータス: **完了（2026-11-30 コミット `413db7a` にて Tier 1–3 実施済み）**  
親ドキュメント: [DESIGN-v0.md](DESIGN-v0.md) / [STAGE2-DESIGN.md](STAGE2-DESIGN.md) / [STAGE3-DESIGN.md](STAGE3-DESIGN.md) / [STAGE4-DESIGN.md](STAGE4-DESIGN.md) / [AGENTS.md](../AGENTS.md)

本書は、Stage 4 完了後の全体コードレビュー（Swarm 多角監査＋横断チャレンジ検証）および `/grill-me` での設計合意（D1–D7）に基づき、TriadScript の健全性・保守性・コード規模を回復するための剪定・バグ修正・リファクタリング計画をまとめたものです。

---

## 1. 背景と定量現状

### 1.1 コード規模の実測（2026-11-29 作業ツリー時点）

- **`packages/` 全体（`node_modules` / `.triad-cache` 除外）**: **125,886 LOC**（133 files）
  - **本番ソース**: **70,450 LOC**（52 files = `packages/compiler/src` **66,999 LOC** + `packages/core/src` **3,451 LOC**）
    - 前身 `szigyr` v1 コンパイラ（24,269 LOC）の **2.76 倍**。
  - **テスト資産**: **55,436 LOC**（81 files = `packages/compiler/test/*.ts` **43,129 LOC** + `mbt/*.ts` **11,771 LOC** + `fixtures/**/*.ts` **536 LOC**）

### 1.2 肥大化の経緯と 2 つの根本原因

Stage 1 剪定（`c5c2a8e`: **10,958 LOC**）・Stage 2 剪定（`8da7d43`: **34,471 LOC**）までは定期的な剪定が機能していたが、Stage 3（`84c6135`: **50,194 LOC**）→ Stage 4（`6ec2964`: **67,779 LOC**）→ 連続レビュー修正（`c847f4a` → `9a1c0fe` → 未コミット差分 **70,450 LOC**）を経て再膨張した。

1. **本質機能の拡大に伴う構造的重複（約 80–85%）**:
   - `packages/core/src/index.ts` で数値幅（`i8..f64`, `i64`/`u64`）と借用型（`Ref<T>`/`Mut<T>`）を透過 TS エイリアスとしたため、`strict-resolve.ts`（1,452）・`gendesc.ts`（1,002）・`mutate.ts`・未コミット `managed-ownership.ts`（`+679` 行）がそれぞれ独自に AST `TypeNode` 型解決・ジェネリック展開を再実装している。
   - `emit-c-napi.ts`（4,348）と `wasm-runtime.ts`（3,701）、および `prove.ts`（5,165）と `ir-walk.ts`（324）の間で境界ランタイム・IR 走査・Worker/Spawn ハーネスが多重実装されている。
2. **「レビュー指摘 → 敵対的脱出追跡追加 → 回帰テスト固定化」のラチェット（約 15–20%, 推定 8k–12k LOC）**:
   - 一度 `shortcut:` で境界を引いた項目に対し、「`.bind`/算出キー/`Object.defineProperty`/高階型体操で抜けられる」という指摘ごとに局所追跡と回帰テストを積み増した結果、非サンドボックス原則から逸脱した。
   - 象徴例として、未コミットの `managed-ownership.ts:2417-3134` は `L3045` の `shortcut:` で「`getFn()(x)` 等は追わない」と宣言しながら直下で `TypeParamEnv` / `CtxPathStep` を自作して追跡し、新規バグ 4 件と非バッチ `tsgo` IPC 増加を招いている。

### 1.3 検証済み純削減ポテンシャル

| フェーズ | TS 本体純削減目安 | 備考 |
| --- | ---: | --- |
| **Tier 1**: 実バグ修正＋無リスク重複削除 | **~550–750 LOC** | 仕様変更ほぼなし |
| **Tier 2**: 非サンドボックス方針・規則単純化 | **~2,200–2,900 LOC** | `shortcut:` 明記と一部ハードニングテスト見直し要 |
| **Tier 3**: 構造統合・テーブル駆動化・分割 | **~2,600–3,500 LOC** | `ir-walk` / AST 型解決 / `prove.ts` / Spawn・境界統合 |
| **小計（TS 本体）** | **~5,400–7,000 LOC** | 現行 **70,450 LOC の約 8–10% 削減** |
| **＋ C ランタイム静的 `.h` ヘッダ外出し** | **追加 ~1,400–1,600 LOC** | **総計 ~6,800–8,600 LOC 圧縮** |

---

## 2. グリル確定判断（D1–D7）

1. **D1（全体スコープと進め方）**:
   - Tier 1（バグ修正＋無リスク削除）→ Tier 2（脅威モデル再定義＋脱出対策削減）→ Tier 3（構造統合・分割・`.h` 外出し）まで一貫した設計方針を採る。
   - 本ターンでは設計ドキュメント（`AGENTS.md` / `DESIGN-v0.md` / 本書）の更新までを完了し、実コード変更（Tier 1〜3）は次ターン以降の指示を受けて段階的に実施する（2026-11-30 コミット `413db7a` にて Tier 1–3 実施完了）。
2. **D2（脅威モデル再定義 — 非サンドボックス原則）**:
   - `AGENTS.md` に「敵対的 JS サンドボックス的脱出追跡を行わない」を不変条件として明記する。
   - `Object.defineProperty` エイリアス/計算キー `E5003`、`fn.constructor`、`Reflect.apply`/`.bind()()` 多段追跡、バレル別名 `capMint*`、動的/算出キー偽造、ネスト分割代入・高階型体操の静的追跡を削除・単純化し、該当ハードニングテスト（`audit-regressions.test.ts:649-832` Items 6–9、`stage1-hardening.test.ts`、`boost-v2-regressions.test.ts` 等の該当項目）を計画に沿って削除または緩和する。
   - C/Wasm 実行時防御・`--release` 健全性・無改造 `tsc --noEmit` 互換・直接構文検査は一切緩めない。
3. **D3（`managed` `E2005` / `E1004` / `managed-ownership` 整理）**:
   - **`managed-ownership.ts`**: `Ref<T> = T` / `Mut<T> = T` を維持（ブランド付与は既存 `tsc` コード互換を壊すため不採用）しつつ、未コミット増分 `L2417-3134` の `TypeParamEnv` / `CtxPathStep` 自作型評価器を縮退して [STAGE2-DESIGN.md §1.1.5](STAGE2-DESIGN.md#L40) および `L3045` `shortcut:` の「直接の関数・メソッド・明示型注釈変数」限定ルールへ戻す（`-450〜550 LOC`）。ネスト分割代入と borrow 引数への `.call`/`.apply`/`.bind` 転送再現も一括拒否へ簡素化する（`-200〜245 LOC`）。
   - **`E2005` / `E1004` コア維持＋周辺削減**: `OwnedStruct readonly` 剥奪、配列/タプル/`ReadonlyArray`、関数戻り値・メソッド双変性、直継承 `class extends`/`implements`、直接 `Map`/`Set`/`Promise` 型引数の `E2005` コアは維持する。一方、`SubMap`/`.forEach`・`SubPromise`/`.then` 逆推論、`overwrittenAfter` 拡散上書き、配列スプレッド分解、非対称 setter、`yield*`、変長タプル精密整列、`overlay-any.ts` の `CallAnyCtx` 局所 `any` 推論器、`type-analysis.ts` の `[Symbol.iterator]` 手書き走査・`PropertyDescriptor` 2 型特例を削減する（`-900〜1,050 LOC`）。
4. **D4（`strict`/`rt` サブセット整理 — 折衷案 1）**:
   - **維持**: `Ring.create` 用フラット `OwnedStruct` 分割代入、`inferManagedArgStrictType`（`strict-check.ts:457-550`、開発体験維持のため残置）、単一バリアント→`taggedUnion` 昇格（`coerceExpr` の余剰フィールド残存バグは修正）。
   - **削減・厳格化**: `E3008` 確定後の二次 `E3005`/`E3006` 追跡 `collectBranchPlaces` 削除、`checkManagedBoundary` ブラケット/分割代入の一括拒否＋15 箇所 `hasRtCapabilityType` 抑止ガード統合、モジュール定数 AST 解釈の二重実装統合、非定数 `case` と非終端 fallthrough `switch` の禁止（定数 `case`＋空でない `case` 終端必須へ制限）、`taggedUnion` 部分集合組替の簡素化（計 `-500〜600 LOC`）。
5. **D5（`prove.ts` 同期化・自動不変条件・4 分割）**:
   - `synthesizeCountingAutoInvariants`（`prove.ts:3412-3522`）が生成する 2 種の不変条件候補（`i >= initTerm` および `i == initTerm || cmp(i + offset - step, bound)` 等）は、本体が `i` 非変更・`bound` ループ不変かつ `exact`・ステップオーバーフロー検査ありの前提下で SMT `Int` 上の代数恒等式であるため、`L3510` の `await runSmtBatch(...)`（`IrFnProver` 唯一の非同期根源）を廃止して同期構築に切り替える。
   - これにより `IrFnProver` 全体を完全同期化し、重複していた 434 LOC の同期評価器（`evalContractStmts` / `evalPureExpr` / `evalPureEnsuresBody`、`L1934-2369`）を削除する。併せて `IrFn` に構造化 `requires: IrRequires[]` を導入（`collectLeadingRequires` 逆推定廃止）、`ir-walk.ts` へパス付汎用 `mapIrExpr`/`mapIrStmt` を追加して手動 `switch` 走査を置換し、`ir-rt-traps.ts` / `prove-loop.ts` / `prove-smt.ts` / `prove.ts` へ 4 分割する（`-850〜1,000 LOC`）。
6. **D6（C/Wasm 境界・静的 `.h` 外出し・周辺統合）**:
   - `emit-c-types.ts:415-1325`・`emit-c-napi.ts:171-905`・`emit-c-wasm.ts:103-326`（計 ~1,870 LOC）の埋め込み C ランタイム文字列を `packages/compiler/src/c/*.h` へ外出しし、`readFileSync(new URL("./c/...", import.meta.url), "utf8")` で読み込む（`-1,400〜1,600 LOC`、C 静的警告チェック適用）。
   - `emit-c-handles.ts` を拡張して `NapiRegistry` / `WasmSchemaBuilder` とマジック定数（`RING_HDR_BYTES=192`, `TRIAD_ARENA_HEADER_SIZE=144`, `Symbol.for("triad.*")`）を一元化し、`emitHandleClassMethods` / `emitRtAudioKernels` を記述子テーブル駆動化する（`-950〜1,150 LOC`）。
   - `headercheck.ts` の直列 `cc` 多重起動を 1 回バッチ `_Static_assert`（失敗時二分特定）へ高速化する。
   - `@triad/core`: `core/index.ts` から `createFakeSpawn`・`Resource` 実装・数値変換実装（~510 LOC）を `core/internal.ts` へ移し、`core/index.ts` は公開型定義と 1 行ラッパのみ（934 → ~450 LOC）にして MCP `triad://core-types` 負荷を半減する。
   - `emit-managed-mutate.ts` 分離、`core/internal.ts` への共通 `runWorkerIsolate` / `createHostSpawnController` 抽出、`test-runner.ts` / `mutate.ts` / `build-node.ts` / `build-browser.ts` の文字列埋込 JS ブリッジ統合、`overlay.ts` フェーズ分割、`ts-host.ts` からの `package.json exports` 解決分離を実施する。
7. **D7（未コミット作業ツリーと実行順序）**:
   - 現作業ツリーの有効な実バグ修正（`mutate-exec-worker.ts` 隔離、`build-cache.ts` 原子的書き込み基盤、`spawn-node`/`build-browser` 停止状態管理、`strict-body` `??=`/`invariant`、OOM 前処理等）は保持した上で、Tier 1 → Tier 2 → Tier 3 の順で実装を進める。

---

## 3. 削ってはいけない Load-Bearing 安全境界 & モジュール依存制約

### 3.1 維持必須（`Keep — load-bearing`）領域
- **無改造 `tsc --noEmit` 互換**: `Ref<T> = T` / `Mut<T> = T` の透過エイリアス維持、数値型エイリアス、`*.c.d.ts` 分離。
- **C / Wasm メモリ安全**:
  - 2-phase JS getter 再入防御＋`TriadPendingMoves`（`packages/compiler/src/emit-c-napi.ts` / `packages/compiler/src/emit-c-napi-handles.ts` / `packages/compiler/src/wasm-runtime-{codec,handles,transfer}.ts`）。
  - 128-bit `TRIAD_HANDLE_TAG` / `class_id` / `TRIAD_CTOR_SENTINEL` / `TRIAD_RT_BOX_TAG`。
  - `TriadTrapBus` / `TriadRing` の mutex＋生リスト検証（`packages/compiler/src/c/triad_napi.h:47-144`、`packages/compiler/src/c/triad_core.h:494-618`）。
  - `pool_restore` の `free_stack[i] < cap` 境界検査（`packages/compiler/src/emit-c-types.ts:1473-1492`）。
  - `ir-lower.ts` の CFG 合流 `liveOwned`・全脱出路 Drop・`Resource` LIFO `resourceSlots`。
  - `emitMutUnionGuard`（`packages/compiler/src/emit-c-core.ts:280-297`）、`AudioWorklet` 用 `decodeUtf8Fallback`（`packages/compiler/src/wasm-runtime-types.ts:444-473`、全面削除不可）。
  - `strict-ownership.ts` / `managed-ownership.ts` の通常借用検査・`T013` スライス重複検査。
- **`--release` 健全性（false-proved ゼロ / C11 UB ゼロ）**:
  - `packages/compiler/src/prove-smt-types.ts:23-30` / `packages/compiler/src/prove-smt.ts`（`inexact` / `havoced` / `pathExact` / `pathHavoced`）、`packages/compiler/src/emit-c-core-expr.ts:151-175`（`noMinDivOverflow` + `rem(MIN, -1) === 0`）、`packages/compiler/src/prove-smt-expr.ts:392-405`（非リテラル float→int `T003` 保持）、`packages/compiler/src/prove.ts:604-700` & `packages/compiler/src/ir-rt-traps.ts:32,211,511`（`externallyCallable` と `trapFreeFns` 不動点）。
  - `packages/compiler/src/emit-c-core.ts:679-710`（`isDeletableStmt`）& `packages/compiler/src/emit-c-core-analysis.ts:346-360`（`stmtHasMoveOrTake`, `typeContainsNarrowableOrOwned` による `Option`/`Result`/`taggedUnion` narrowing ガード非変異と `move` 含有文非削除）。
- **キャッシュ・ランタイム不変条件**:
  - `packages/compiler/src/mutate.ts:827-1158` の `topDeclByKey` / `nonFnContextHash` と推移 `import` 追跡（`nonFnContextHash` が関数/クラスを除外しているため削除不可；bare `name` 衝突バグ修正済み）。
  - `TRAP_BRAND`（`packages/core/src/trap.ts:26-39`） / `TEST_FAILURE_BRAND`（`packages/core/src/internal-test.ts:146-159`）、`emit-managed.ts` の ASI 防御、`packages/compiler/src/overlay-boundary.ts:96,125,166` / `packages/compiler/src/overlay.ts:964-969` の静的・動的 `@kw4r3n/triad-core/internal` 禁止（`E5003`）。

### 3.2 コンパイラ内部のモジュール境界制約（`packages/compiler/test/emit-c-wasm.test.ts:1354-1414`）
Tier 3 の統合・ファイル分割時は以下を厳守する：
- `packages/compiler/src/*.ts` 間の**循環依存ゼロ**および `packages/core/src/*.ts` 間の**実行時循環依存ゼロ**。
- `emit-managed.ts`（および分離先の `emit-managed-mutate.ts`）は `test-runner` / `emit-c-*` / `native` / `wasm` / `overlay` / `ir-lower` / `node:fs` / `node:module` / `node:os` を import してはならない。
- `build-cache.ts` は `ts-host` / `typescript/unstable` を import してはならない。
- `wasm-runtime.ts` / `wasm-runtime-types.ts` / `wasm-runtime-ring.ts` / `wasm-runtime-codec.ts` / `wasm-runtime-handles.ts` / `wasm-runtime-transfer.ts`（6 ファイル）は `node:` / `typescript/unstable` / `ts-host` / `native` / `wasm-build` を import してはならない。
- 共通抽出先は一方向依存の末端（`ir-walk.ts` / `core/internal.ts` / 独立ユーティリティ）に置くこと。

---

## 4. 段階的実装ロードマップ

### Tier 1: 実バグ修正＋無リスク重複削除（推定純削減: ~550–750 LOC）

#### 1-A. 検証済み実バグの修正
> [!NOTE]
> 以下は実装時に誤って触らないこと（非バグ確認済）：`strict-body.ts:343-348` の `if (x !== undefined) x += i32(2)` に対する `E2003`（`ir-lower.ts` の `Option` 複合代入未実装を防ぐ意図的ガード、`audit-regressions.test.ts:843-850` で検証済）、および `strict-ownership.ts:1023-1061` の `OwnedStruct<Option<Owned>>` `??=`（型システム上 `E4002` で到達不能）。

- **C/Wasm 境界・メモリ安全**:
  - `core/internal.ts:574-591`: `reclaimTransferTokens` で引数 `inst` より `packedTokenOrigin.get(v)` を優先し、C `TriadRing*` の Wasm 回収関数への誤配送リークを防止。
  - `wasm-runtime.ts:3521-3539`: `materializeNativeFn` `ownedStruct` 例外時 `catch` で `triad_wasm_free` 前に `triad_wasm_drop_by_layout` を呼ぶ。
  - `emit-c-napi.ts:3063-3074`: `triad_napi_materialize_native` `ownedStruct` の二重 `memcpy` とカウンタ増減を解消。
  - `emit-c-napi.ts:344-353`: `triad_napi_drain_trap_bus` で `core.trap_code != 0` のままスキップした際は `bus->state = 0` にしない。
  - `emit-c-napi.ts:2899-2925`: `triad_napi_reclaim_ring_token` の N-API `napi_pending_exception` 処理漏れ修正。
  - `emit-c-core.ts:3455`: `cfn` ラッパから RT 不安全（`/proc/self/maps` 誘発）な `triad_ctx_init_stack_limit` を削除（`emit-c-napi.ts:3499-3504` と統一）。
  - `wasm-runtime.ts:3408-3426` vs `emit-c-napi.ts:3567-3578`: `RtAudioBox.render`/`free` にレシーバ `this` 検証を追加して C/Wasm パリティ一致（＋`wasm-runtime.ts:762` `txPort` 例外保護）。
  - `emit-c-types.ts:2051, 2134-2145`: `_Alignof(E) > 16` の `CStruct` に対する `Arena` 整列保証または制限検査。
  - `headercheck.ts:112-123, 250-251`: `ENOENT`（`cc` 不在）とヘッダ不在の分離、`f32` 定数範囲・精度検証。
- **`strict` / `overlay` / `prove` / `smt`**:
  - `strict-body-state.ts:282-326` + `strict-types.ts:1089-1156`: `OwnedStruct`（および `Result`/`Ref` 内）の構造的幅部分型素通りを `E4002` で拒否。
  - `ir-lower.ts:938-981`: `coerceExpr` で狭い `targetTy` へ変換時に余剰フィールドを除去。
  - `strict-body.ts:1631-1636`: 戻り型無注釈関数の空 `return;` で `recordInferredReturn(VOID_T)` を記録。
  - `strict-check.ts:857-888`: `ns["strictFn"]()` での `managedCallTargets` 登録漏れ修正。
  - `overlay.ts:1022-1026`（`<T extends ExtAny>` 制約への `E1004` 検査追加）＋ symlink 経路時の `file` パス正規化統一（`L147, 2589`）。
  - `prove.ts:3749-3759`: `checkLoop` の `break` 時 `exitFalseSt` と `breaks` の `pathExact` / `pathHavoced` 伝播漏れ修正。
  - `smt.ts:523, 545-570, 33-53`: バッチエラー誤帰属修正、Phase 2 タイムアウト検出、不在バイナリの永続キャッシュ見直し。
- **Spawn / Build / Mutate / Cache**:
  - `core/internal.ts:718-771`: `failWaiters` 二重呼出での `hasPendingError` 再武装抑止。
  - `build-node.ts:684-686` / `build-browser.ts:785-787`: `await l.stop()` の後に `port.close()` を実行。
  - `build-node.ts:149`: `resumeCtx` に `__activeCtxs.includes(ctx)` 検査を追加。
  - `build-browser.ts:468-524`: `__loadedWorkletContexts` のキャッシュキーに `workletUrl` を含める。
  - `emit-managed.ts:2516`（`__triad_iso_N` への `isolatePrefix` 付与）＋ `L822-843`（ブロック無し `switch case` の `await using` 衝突回避）。
  - `build-cache.ts:344-399`: `mergeWriteJsonCacheAtomic` の stale ロック TOCTOU・`Atomics.wait` メインループ停止・2s 超過サイレント破棄の解消（＋ `fingerprintCIncludes` 上限スキップ通知/安全側フォールバック）。
  - `mutate.ts:1258, 1276`（`topDeclByName` を `canonFile` 付きに変更、`extraCflags`/`extraLdflags` を常時キャッシュキーへ含める）、`mutate-exec-worker.ts:510-517`（`import()` への `capturing` 適用）・`L842-846`（`StepLimitReached` 後の残テスト実行）、`test-runner.ts:689-696`（非 clone 値時の `{ ok: true }` 上書き防止）、`review-runtime-build.test.ts:599`（同一変数引数の `?.` テスト修正）。

#### 1-B. 無リスク重複・不要コード削除
- `emit-c-core.ts:515-696` (`someIrExpr` → `ir-walk.ts`, `-175`)、`ir-lower.ts:498-591` (`anyIrExprChild` → `ir-walk.ts`, `-94`)
- `emit-managed.ts:443-490` (`jsFlowStmts`, `-55`) ＋ `emit-c-core.ts:750-807` (`flowIrStmts`, `-60`)
- `emit-managed.ts:1066-1108` (`t.forAll` 単独フォールバック, `-40`)
- `mutate-exec-worker.ts:262-432`（3 重スナップショット → `snapshotDynamic` 1 本化, `-110`）
- `prove.ts:1890-1913` (`bitwiseTerm`, `-30`)、`smt.ts:64-92` (`getZ3WasmId`, `-25`)、`arbitrary.ts:421-424, 549-650` (`-55`)、`cdecl.ts:62`/`native.ts:87` 非 Linux フラグ (`-20`)、`emit-c-napi.ts:2283-2291` (`-8`)

### Tier 2: 非サンドボックス方針・規則単純化（推定純削減: ~2,200–2,900 LOC）
- `managed-ownership.ts` 未コミット AST 推論器（`L2417-3134`）縮退＋ネスト分割代入・`.bind`/`.call` 一括拒否（`-650〜795 LOC`）
- `overlay.ts` の `fn.constructor`・`Object.defineProperty` エイリアス/計算キー `E5003`・`capMint*` バレル追跡・重複メンバー/分割代入キュー統合（`-480〜620 LOC`）
- `variance.ts` + `overlay-variance.ts` の特殊サブクラス逆推論・拡散上書き・非対称 setter・`yield*`・変長タプル整列削除（`-650〜800 LOC`）
- `overlay-any.ts` (`CallAnyCtx`) + `type-analysis.ts` (`[Symbol.iterator]`, `PropertyDescriptor` 特例) + `contracts.ts` (`.bind()()`/`Reflect` 追跡) 削減（`-285〜325 LOC`）
- `strict-ir` サブセット整理：`collectBranchPlaces` 削除、`checkManagedBoundary` ブラケット/分割代入一括拒否＋`hasRtCapabilityType` 統合、非定数/fallthrough `switch` 禁止、`taggedUnion` 部分集合組替とモジュール定数重複解消（`-500〜600 LOC`）
- `test-runner.ts:266-399` (`findTestFfiCalls`, `-85`)、`emit-managed.ts:343-387, 749-776` (`constGuardAliases`・`preserveAsyncCtx` 限定, `-125〜185`)、`core/internal.ts:948-1222` (`showVal`/`safeDetailVal`/特殊 `deepEq` 縮退, `-100`)、`mcp.ts` テーブル駆動バリデーション＋走査簡素化（`-120〜180`）
- 対応するハードニング回帰テスト群（`audit-regressions.test.ts` Items 6–9、`stage1-hardening.test.ts`、`boost-v2-regressions.test.ts`、`emit-c-asan.test.ts` 一部）の整理・期待値更新。

### Tier 3: 構造分割・クロススライス統合（推定純削減: ~2,600–3,500 LOC、`.h` 外出し込 ~4,000–5,000 LOC）
1. **AST `TypeNode` 型解決コア統合**: `strict-resolve.ts` + `gendesc.ts` + `mutate.ts:555-642`（`-550〜650 LOC`）。
2. **`ir-walk.ts` 統一 ＋ `prove.ts` 同期化・4 分割**: `mapIrExpr`/`mapIrStmt` 追加、`synthesizeCountingAutoInvariants` の代数恒等式同期化、`evalPureExpr` 434 LOC 削除、`IrFn.requires` 構造化、4 モジュール分割（`-850〜1,000 LOC`）。
3. **C/Wasm 境界・`.h` ヘッダ外出し・`headercheck` バッチ化**: `packages/compiler/src/c/*.h` 外出し（`-1,400〜1,600 LOC`）、`NapiRegistry`/`WasmSchemaBuilder`/定数一元化＋記述子テーブル駆動化（`-950〜1,150 LOC`）、`headercheck.ts` 1 回バッチ `_Static_assert` 化。
4. **Spawn / Worker / Build / Core / Overlay 分割統合**: `core/internal.ts` への共通 Worker/Spawn 制御集約、`core/index.ts` 半減（934 → ~450 LOC）、`emit-managed-mutate.ts` 分離、`overlay.ts` フェーズ分割、`ts-host.ts` パッケージ解決分離（`-550〜700 LOC`）。

### 検証基準（各 Tier 完了時）
- `pnpm typecheck` および `pnpm typecheck:sample` がゼロエラー（無改造 `tsc` 互換維持）。
- `pnpm test`（全ユニット・MBT・回帰テスト）全件パス。
- `--backend=both` 差動テストおよび `emit-c-asan`（ASan + UBSan + LSan）がリーク・UB ゼロでパスすること。
