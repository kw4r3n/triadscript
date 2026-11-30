# TriadScript 保守簡素化（Ponytail 監査）＆高速化計画

作成日: 2026-11-30  
ステータス: **Phase 1–3 全件完了（Phase 1: `84526bf..d0ea7a2`、Phase 2: `2aa455b..1a6a62e`、Phase 3: `cda832a..d486b17`）**  
親ドキュメント: [DESIGN-v0.md](DESIGN-v0.md) / [REFACTOR-PLAN.md](REFACTOR-PLAN.md) / [STAGE5-DESIGN.md](STAGE5-DESIGN.md) / [AGENTS.md](../AGENTS.md)

本書は、Stage 5 完了後の全コードベース（`packages/` 全域 **79,524 LOC** および `bench/workloads/`）に対する読み取り専用 `/ponytail-audit` スウォーム（8 スライス並列監査＋横断検証 `#1–#20`）と、別 AI レビュー（`A1–C28`）の照合・実コード検証結果を統合した保守簡素化（重複・極端なエッジケース削除）および高速化（生成 C/Wasm ランタイム・コンパイラ双方）の実施計画です。

- **想定負荷**: 10〜200+ ファイル規模の対話 CLI・CI（`check`/`test`/`build`/`run`/`prove`/`mutate`）、常駐 `triad mcp`、`.triad-cache/` を共有する並列ワーカー、10M〜20M 回ループ（`bench/workloads`）、48 kHz リアルタイム音声 DSP、60 fps 描画ループ。

---

## 1. エグゼクティブサマリー（定量見込み）

### 1.1 コード・ビルド出力削減見込み（Lean）

| 区分 | 見込み | 備考 |
| --- | ---: | --- |
| **総削減（コード整理 `#17–#18` + `C27` `wasm.ts`）** | **`~-3,050 LOC`** | `pkg-resolve` 自前レキサー置換・多重ウォーカー統合・dead code・Tier 2 残骸削除・`@triad/*` 共通化（バグ修正＋キャッシュ追加差し引き後の純減 **`~-2,850〜-3,100 LOC`**） |
| **積極削除上限（`#19` `overlay-any` 緩和・`gendesc` 統合込み）** | **最大 `-3,287 LOC`** | 任意選択（3 件の重複抑止テスト緩和などを含む） |
| **非オーディオのブラウザビルド出力** | **`-92 KB` / ビルド** | `ir.rtAudioKernels` 空時の未使用 `triad-worklet.js` 出力＋2 回目 `esbuild` 停止 |
| **外部依存削減** | **`-0` 依存** | `esbuild` / `typescript` / `z3-solver` の最小構成を維持 |
| **別途方針判断対象（解説資料）** | `docs/mbt-overview.html`（`-2,384 行`） | **Phase 2 で削除済み**（コードからの参照ゼロ、`C28`） |

### 1.2 高速化サマリー（実測・検証済み）

#### ランタイム・生成コード（C11 / N-API / Wasm / Host I/O）

| 領域 | 該当項目 | 主な施策 | 実測・期待効果 |
| --- | --- | --- | --- |
| **RT 音声 DSP（C `-O2`）** | `#15` | `detmath.tanh` を fdlibm `expm1` 化、`expField`/`chop21` 削除 | `examples/synth-pad/dsp.ts`（102.4 万サンプル）**`259.2ms → 40.6ms`（6.38× 高速化、`maxF32Diff = 0`）** |
| **Wasm `Vec.push` / メモリ** | `#13`, `A3` | `triad_realloc` 末尾・隣接ブロック インプレース拡張＋`bool` 返却 `vec_push` | `push_grow` **3.0–3.2× 高速化**（`2.13 → 0.66 ns`、Rust `0.85 ns` 逆転）、ピーク RAM **半減（256 → 128 MiB）** |
| **Wasm JS↔Wasm ABI** | `#13`, `A1` | スカラー/スライス直接サンク＋`triad_wasm_ctx_ptr()`＋共有 scratch | `call_scalar` **6.5–31×**（`148.7 → 4.75–14 ns`）、`call_slice_small` **7.3–33×**（`247.8 → 7.4–23 ns`）、汎用構造体でも `-30–60 ns/call` |
| **Wasm `alloc_small` / コピー** | `#13`, `A4` | `triad_heap_end_bytes` キャッシュ＋`vec_create`/`drop` inline 化＋`memcpy`/`memset` ワード化 | `alloc_small` **-16%**（`27.7 → 23.4 ns`）、コピー律速部 **3–8× 高速化** |
| **C11 ホットループ** | `#14`, `A7` | `TriadCtx *restrict ctx`＋直接トラップ分岐＋安全 `!fn.unsafe` スライス `restrict`＋`for` 正規化 | `t4` **-18.5%**（`40.1 → 32.7 ms`、対 Rust `1.14×`）、ベクタ化阻害の `for_first` 解消 |
| **C N-API ラッパ** | `#14`, `A5` | borrow 検証 `<= 1` fast-path＋不要 TLS/Phase-2/64B スタック化＋leaf 免除 | `call_scalar` **-18%〜-26%**、`call_slice_small` **-14%〜-25%** |
| **Prover 連携チェック削減** | `#12` | リテラル整数キャスト畳み込み＋定数右シフト `>>`/`>>>` エンコード | `t1..t5`+`m` 全 25 ループの自動不変条件回復（`t4:77 T001` 証明）＋4 箇所のホット検査削除 |
| **Host I/O・`Port`・SDL** | `#10`, `#15` | `Port` head インデックス化・`Buffer`/`TextDecoder` UTF-8・SDL 高水位テクスチャ保持 | `Port` **26–43×** `O(N^2)` 解消、HTTP `.text()` **12×**、GPU alloc 120 回/秒削減 |

#### コンパイラ・ツールチェーン（Frontend / SMT / Build / CLI）

| 領域 | 該当項目 | 主な施策 | 実測・期待効果 |
| --- | --- | --- | --- |
| **SMT 証明（`prove` / `--release`）** | `#12`, `B15` | Phase 1 `(get-info :reason-unknown)` 削除・リテラル畳み込み・`!exact` モデル省略・`solver` 渡し・`(reset)` 再利用 | Z3 Phase 1 **5.3×**、クエリ数 **-55.4%**、モデル探索 **-23.3%**、ウォーム `prove` 総合 **5–10× 高速化** |
| **Frontend（`check` / `mcp`）** | `#11`, `B13–14`, `B17`, `B21` | `checkIsTriadCorePath` キャッシュ先行・`host.checker` メモ化・FS 遅延登録・`strict-check` バッチ化・`bundled` メモ化・`WeakMap` 型キー・MCP `collectGraphSafe` 廃止 | `triad check` / build / MCP 総合 **40–65% 短縮**（`checkFiles` 単独 **-24%〜-37%**、`runStrictChecks` **-10%〜-45%**） |
| **コールド C `.node` ビルド** | `#14` | コールド N-API グルー `#pragma GCC optimize("O1")`＋dev `triad test` `optimize: "O1"`（任意で `clang` 優先） | GCC 単体で **-28%〜-59%**（dev テスト **-38%**）、`clang` 併用で **2.2–2.6× 高速化** |
| **CLI / `triad run` / `test` / `mutate` / `headercheck`** | `#6`, `#9`, `#16`, `B9`, `B16`, `B18`, `B10` | `O(2^d)` 修正＋CLI 遅延 import＋軽量 `run` キャッシュ＋`mutate` 逆引き＆並列＋単発 `headercheck` | `explain` **232 → ~30 ms**、ウォーム `triad run` **326 → ~75 ms**、`headercheck` **2.7×**（35.4 → ~13 ms） |

---

## 2. 守るべき安全境界・モジュール制約（触らない領域）

### 2.1 変更不可の Load-Bearing 安全境界（[AGENTS.md](../AGENTS.md) §2 / [REFACTOR-PLAN.md](REFACTOR-PLAN.md) §3.1–3.2）

- **標準 `tsc` 無改造互換**: 全ファイル `.ts` 維持、`Ref<T> = T` / `Mut<T> = T` の透過エイリアス、数値幅型エイリアス、`*.c.d.ts` 分離を維持する。
- **非サンドボックス原則**: 敵対的 JS 呼び出し元を静的に封じるモグラ叩き（`Object.defineProperty` / `Reflect.apply` / 算出キー偽造追跡など）を再導入しない。`shortcut:` コメントは意図的境界として尊重する。
- **C / Wasm メモリ安全**:
  - 2-phase JS getter 再入防御＋`TriadPendingMoves`（[emit-c-napi.ts](../packages/compiler/src/emit-c-napi.ts) / [wasm-runtime.ts](../packages/compiler/src/wasm-runtime.ts)）。
  - 128-bit `TRIAD_HANDLE_TAG` / `class_id` / `TRIAD_CTOR_SENTINEL` / `TRIAD_RT_BOX_TAG`。
  - `TriadTrapBus` / `TriadRing` の mutex＋生リスト検証、`triad_pool_restore` の `free_stack[i] < cap` 境界検査。
  - `ir-lower.ts` の CFG 合流 `liveOwned`・全脱出路 Drop・`Resource` LIFO `resourceSlots`。
  - `emitMutUnionGuard`（[emit-c-core.ts](../packages/compiler/src/emit-c-core.ts)）、`AudioWorklet` 用 `decodeUtf8Fallback`、`cfn` スタック限度検証。
- **`--release` 健全性**: `inexact` / `havoced` / `pathExact`、`noMinDivOverflow` + `rem(MIN, -1) === 0`、非リテラル float→int `T003` 保持、`externallyCallable` と `trapFreeFns` 不動点、narrowing ガード非変異。
- **モジュール境界制約（[emit-c-wasm.test.ts](../packages/compiler/test/emit-c-wasm.test.ts#L1343-L1375)）**:
  - `packages/compiler/src/*.ts` 間の**循環依存ゼロ**。
  - `emit-managed.ts`（および `emit-managed-mutate.ts`）は `test-runner` / `emit-c-*` / `native` / `wasm` / `overlay` / `ir-lower` / `node:fs` / `node:module` / `node:os` を import 禁止。
  - `build-cache.ts` は `ts-host` / `typescript/unstable` を import 禁止。
  - `wasm-runtime.ts` は `node:` / `typescript/unstable` / `ts-host` / `native` / `wasm-build` を import 禁止。
  - `emit-managed.ts` の ASI 防御、`TRAP_BRAND` / `TEST_FAILURE_BRAND` を維持。

### 2.2 検証で「不採用・誤認・条件付き」と確定した項目（再導入禁止）

| 項目 | 判定 | 実コード根拠と正しい対処 |
| --- | --- | --- |
| **`A8`: 非リーフ `call_depth` サンプリング化** | **不採用** | [mbt/resource.ts](../packages/compiler/test/mbt/resource.ts#L851) の厳密 `TRIAD_MAX_CALL_DEPTH (2048)` 解放契約と [boost-v2-regressions.test.ts](../packages/compiler/test/boost-v2-regressions.test.ts#L761-L768) の 1 MiB Wasm シャドウスタック redzone `T006` 契約に違反し、大フレームで SIGSEGV/OOB 化する。代わりに `#14` の「0 呼び出し export leaf 免除」と `slice _fill` inline 化のみ採用する。 |
| **`#18` 案: `smt.ts` `binProbeCache` 負キャッシュ** | **不採用** | [stage4-b.test.ts](../packages/compiler/test/stage4-b.test.ts#L2002)（`binProbeCache does NOT cache missing { ok: false } permanently`）と [REFACTOR-PLAN.md](REFACTOR-PLAN.md#L125) に違反。代わりに `#12` の「`proveIrModule` から `opts.solver` を引数渡し」で `detectSolver()` 再起動（-48ms）を解消する。 |
| **`A2`: `Vec.filled(..., 0)` が `t4` で遅い** | **部分誤認** | [emit-c-core.ts](../packages/compiler/src/emit-c-core.ts#L258-L259), [L1548-L1552](../packages/compiler/src/emit-c-core.ts#L1548-L1552) で `u32(0)`/`i32(0)` 等の定数 0 は既に `triad_calloc` 版 `_filled_zero` に分岐済み（[t4.ts](../bench/workloads/t4/t4.ts#L113-L115), [stage3-0.test.ts](../packages/compiler/test/stage3-0.test.ts#L656)）。動的に 0 が渡る `_filled` の `memset` 分岐と、`_create`/`_filled_zero` の約 10 行重複統合のみ有効。 |
| **`A6`: 確保会計の `--release` 省略** | **条件付き** | [triad_core.h](../packages/compiler/src/c/triad_core.h#L299-L375) の**予算 3 分岐**を単一フラグ `if (TRIAD_UNLIKELY(ctx->budget_active))` に寄せるのは完全無リスクで採用。`live_allocs` 等 5 カウンタは `--release` でも `Memory.stats()` / リーク検知が参照するため、既定では維持（変更要否は §7）。 |
| **`B12/B13`: `safeRealpath` / `run` `(mtime, size)` キャッシュ** | **条件付き** | `safeRealpath`（[build-cache.ts](../packages/compiler/src/build-cache.ts#L60-L79)）の永続キャッシュは常駐 `triad mcp` や symlink 変更で壊れるため **1 コマンド / `TsHostSession` 寿命に限定**する。`run` キャッシュは `(realpath, mtime, size)` 一致時スキップ・不一致時のみ SHA-256 の 2 段構成にする。 |
| **C11 `restrict` on スライス引数（`#14`）** | **条件付き** | 借用検査＋`T013` により安全関数では非重複が保証されるが、**`!fn.unsafe` かつ `Ptr<T>`/`cCall` エイリアスなし**を必須条件とする。 |
| **`#12/#18` `errorToIoError` 統合** | **条件付き** | `std/url.ts` の `cause.errors[0].code` と `display` の非 `"Error"` `rec.name` フォールバック（[stage5b2-display.test.ts](../packages/compiler/test/stage5b2-display.test.ts#L247)）を**両方保持**し、`display` の 1 行再 export（[stage5b2-display.test.ts](../packages/compiler/test/stage5b2-display.test.ts#L18)）を残す。 |
| **`#5` タプルスプレッド `E2005` 修正** | **条件付き** | 固定タプル長だけ `paramPos` を進める修正に留め、Stage 4.5 Tier 2 で削減した変長タプル精密整列（[REFACTOR-PLAN.md](REFACTOR-PLAN.md#L54)）は復活させない。 |
| **`C25` `@triad/sdl` 複製・`C26` `.d.ts` 鏡像** | **保留** | `@triad/sdl` は依存ゼロ・単一ファイルバンドル前提のため、盲目的にコンパイラ側へ依存させない。`.d.ts` 鏡像（7 ファイル 219 行）も手削除せず生成移行時のみ検討。 |

---

## 3. Must fix（#1〜#10：UB・健全性・実バグ・キャッシュ破損）

### 1. `--release` 誤証明：`Option`/`Result` 引数を callee が書き換えると C11 UB / SIGFPE
- **箇所**: [prove-loop.ts](../packages/compiler/src/prove-loop.ts#L48-L50), [prove-smt.ts](../packages/compiler/src/prove-smt.ts#L1782-L1788), [prove-smt.ts](../packages/compiler/src/prove-smt.ts#L1895-L1903), [prove.ts](../packages/compiler/src/prove.ts#L180-L188)
- **対象**: 関数呼び出しやループ内の変更パスが引数配下に当たるかを判定する `pathIsInside(p, m)`。
- **問題**: 直下の `envKeyMatchesPath`（`prove-loop.ts:L61-63`）と異なり、`optv(...)`/`ok(...)`/`err(...)` ラッパを認識しない。callee が `x: OwnedStruct<{ a: i32 }> | undefined`（`optv(s0).a`）や `Option<Vec<i32>>` / `Result<Vec<i32>, E>` を書き換えても呼び出し側の `postArgs` が変更前の状態を `ensures` に結び付け、`divTrunc(10, r - 99)`（`10 / 0`, `T007`）を**誤証明**して `--release --strict` を通過・SIGFPE 化する（`mutatedParamPaths` キャッシュキーや `havocModPaths` も壊れる）。
- **最小修正案**: `pathIsInside` で `p.includes("(${m})") || p.includes("(${m}.") || p.includes("(${m}@")` も一致させ、`havocModPaths`（`prove-smt.ts:L1898`）からも共通利用する（`+5 LOC`＋回帰テスト 3 件）。
- **放置リスク**: 正当なプログラムのゼロ除算・境界検査が `--release` で消える。

### 2. C11 UB：`Ptr.box<CStruct>`（および `triad_arena_restore`）の過大アライメント誤配置
- **箇所**: [emit-c-core.ts](../packages/compiler/src/emit-c-core.ts#L1859-L1866), [emit-c-types.ts](../packages/compiler/src/emit-c-types.ts#L1512)
- **対象**: `Ptr.box<T>`（[strict-types.ts](../packages/compiler/src/strict-types.ts#L585) で `CStruct` を許可）のヒープ確保。
- **問題**: 16 バイト境界の `triad_malloc(sizeof(T))` へ即座に `*tPtr = tVal;` を実行する。`__attribute__((aligned(32)))` を持つ `Align32Box` の UBSan 実測で即座に `store to misaligned address` UB で停止。`triad_arena_restore` も同様。
- **最小修正案**: `#ifndef TRIAD_FREESTANDING` 下で `_Alignof(T) > _Alignof(max_align_t)` の場合は `aligned_alloc(_Alignof(T), sizeof(T))` を使用し、`triad_arena_restore` もアラインメント対応する（`+3 LOC`＋[review-prover-codegen.test.ts](../packages/compiler/test/review-prover-codegen.test.ts#L1254) に UBSan テスト追加）。
- **放置リスク**: AVX・キャッシュライン（32/64B）境界の C 構造体を `Ptr.box` すると C11 UB・SIGSEGV になる。

### 3. `isNumericMismatch` の幅検査漏れによる `cc` 失敗および暗黙 `double -> int32_t` UB
- **箇所**: [strict-types.ts](../packages/compiler/src/strict-types.ts#L1383-L1454), [strict-body-state.ts](../packages/compiler/src/strict-body-state.ts#L275-L316), [strict-resolve.ts](../packages/compiler/src/strict-resolve.ts#L1349-L1362)
- **対象**: 透過エイリアス `i8..f64` 間の幅・符号違いを `E2003` として止める検査。
- **問題**: `ptr`/`chandle`/`resource`/`fn` と `record -> cstruct` 分岐が欠落しており、`record`/`taggedUnion` も `s.fields.length === d.fields.length` で絞っている。再現テスト 6 件（`Ptr<f64> -> Ptr<i32>`、幅部分型レコード、`taggedUnion`、モジュール定数等）が診断 0 で通過し、`cc` エラーや未検査 `double -> int32_t` C11 UB を吐く。
- **最小修正案**: 欠落種別を追加し、対象フィールドを名前一致で比較するよう `#17` の統一構造走査 `someStrictTypePair` に統合（`findOwnedStructReadonlyViolation`・`hasOwnedStructAssignMismatch` と共有し純 `-95 LOC`、回帰テストを `strict-check.test.ts` / `stage3-a.test.ts` に追加）。
- **放置リスク**: 数値幅の食い違いが C 生成へ漏れ、ビルド失敗やサイレント UB になる。

### 4. 戻り型未注釈の `strict`/`rt` 関数が暗黙 fallthrough で `E4002` にならずゼロ化ハンドル等を返す
- **箇所**: [strict-body.ts](../packages/compiler/src/strict-body.ts#L1720-L1725), [strict-body-state.ts](../packages/compiler/src/strict-body-state.ts#L414-L441)
- **対象**: 戻り型注釈を省略した `strict`/`rt` 関数の推論。
- **問題**: 明示的 `return;` は Tier 1 で修正済みだが、`if (c) return i32(42);` や `Vec.create` 後の末尾到達が診断 0 で通り、`tsgo` は `T | undefined` とみなす一方、C 側は `return 0;` やゼロ初期化された偽 `Vec` を返す。
- **最小修正案**: `checkBlockStmts` 後、`!sig.explicitRet` かつ全トップレベル文が `stmtAlwaysTerminates` を満たさなければ `recordInferredReturn(env, VOID_T, ...)` を記録（`default` 付き網羅 `switch` を `stmtAlwaysTerminates` に追加、`+5 LOC`＋[review-strict-ir.test.ts](../packages/compiler/test/review-strict-ir.test.ts#L921) 横にテスト追加）。
- **放置リスク**: `T | undefined` を期待する呼び出し側へ不正な `0` や壊れた所有ハンドルが返る。

### 5. `managed` 健全性の穴 3 件（算出キー分割代入・`{ p: any }` 型ガード・固定タプルスプレッド `E2005`）＋誤検知 2 件
- **箇所**: [managed-ownership.ts](../packages/compiler/src/managed-ownership.ts#L293-L298), [L1372-L1452](../packages/compiler/src/managed-ownership.ts#L1372-L1452), [L1535-L1570](../packages/compiler/src/managed-ownership.ts#L1535-L1570), [overlay-any.ts](../packages/compiler/src/overlay-any.ts#L384-L403), [variance.ts](../packages/compiler/src/variance.ts#L833-L855)
- **対象**: `managed` 層の所有権・外部 `any`・`E2005` 変性検査。
- **問題**: すべて再現確認済み: (a) `const { [k]: x } = s`（`k: "v" | "n"`）で `hasNonStatic` のみ立ち `extractsAnyOwned` が立たず、`Ref` 越し抽出や所有 `Vec` のエイリアス化が通る。(b) `{ p: any }` へ絞る外部型ガードが `!ta.containsDirectAny(t)`（`L386, L400`）をすり抜ける。(c) `take(...pair, subs)` で固定長タプルでも `paramPos += 1` しか進まず後続の `E2005` が消える。(d) `isSymbolDisposeKey`（`L293-298`）が全 `unique symbol` 呼び出しを `E3006` 誤検知し、`checkWriteTarget`（`L1536, L1562`）が `OwnedStruct` union への所有フィールド代入を `E3007` 誤検知する。
- **最小修正案**: `ownedFields.size > 0` 内での `fieldName === undefined` を即 `E3003`/`E3004` 拒否、`!ta.containsDirectAny(t) ||` 削除、固定タプルのみ `layout.args.length` 加算（Tier 2 削減済み変長タプル精密整列は復活させない）、`L293-298` 削除（`-6 LOC`）＋全 `OwnedStruct` union 許容。
- **放置リスク**: 所有ハンドル二重解放・`any` 流出・`E2005` 抜けが起き、正当なシンボル/union コードが誤エラーになる。

### 6. `emitManagedJs` の `return body;` 欠落による指数時間 `O(2^d)` AST 再描画
- **箇所**: [emit-managed.ts](../packages/compiler/src/emit-managed.ts#L1710-L1722), [L1798](../packages/compiler/src/emit-managed.ts#L1798)
- **対象**: `(` で始まる式文に `;` を補う ASI 防御。
- **問題**: `L1717` で `body = spliceChildren(...)` を構築後、`(` 以外で始まる約 99% の文（`test`/`forAll`/`traps`/`requires`/`await` 等）が `L1798` へ抜けて二重描画される。ネスト深さ `d` で `2^d` 倍に膨張し、破棄描画のたびに内部連番カウンタや `flattenExprToSingleLine` も無駄に走る。
- **最小修正案**: `L1720` の `if (body.trimStart().startsWith("("))` ブロック直後に `return body;` を 1 行追加（`+1 LOC`、ASI 防御は維持）。
- **放置リスク**: ネストの深いテスト・コールバックでコンパイル時間が指数的に悪化する。

### 7. `triad mutate` の `OwnedStruct` リーク変異・bare 名衝突・static/instance キャッシュ衝突
- **箇所**: [emit-managed-mutate.ts](../packages/compiler/src/emit-managed-mutate.ts#L282-L320), [L397-L413](../packages/compiler/src/emit-managed-mutate.ts#L397-L413), [L691-L710](../packages/compiler/src/emit-managed-mutate.ts#L691-L710), [mutate.ts](../packages/compiler/src/mutate.ts#L716-L756), [L1411](../packages/compiler/src/mutate.ts#L1411), [L1473-L1474](../packages/compiler/src/mutate.ts#L1473-L1474), [L1666](../packages/compiler/src/mutate.ts#L1666)
- **対象**: `delete-stmt` の所有権リーク抑止と `.triad-cache/mutate.json`。
- **問題**: (a) `OwnedStruct<T>` は交差型で `getSymbol()` が `undefined` のため `isNativeOwnedType` が常に `false` を返し、`consumeOwnedStruct(box);` を削除してリークさせる（逆にユーザー定義 `Vec`/`Pool` 等を誤抑止）。(b) `strictParamIsBorrow` がファイル名なしの裸名キーで別ファイル・別層関数と衝突。(c) 同名 `static` メソッドとインスタンスメソッドが同一 `cacheId` で毎実行上書きし合う。
- **最小修正案**: `isNativeOwnedType` を既存のキャッシュ済み `ta.isManagedOwnedType(t) || ta.isResourceType(t)`＋`Port`/`Ptr` core 判定へ置換（`-35 LOC`、§3.2 隔離維持）、`strictParamIsBorrow` を所有型引数時のみオンデマンド `getResolvedSignature` へ置換（`-15 LOC`）、`static` メソッドの `label` を区別（`+2 LOC`＋`stage4-c.test.ts` に `consumeOwnedStruct` テスト追加）。
- **放置リスク**: 変異テストでネイティブ `OwnedStruct` がリークし、同名関数/メソッドでキャッシュ破壊が起きる。

### 8. `a && panic(...)` / `a || panic(...)` の SMT ソート不一致で関数全体の証明が破綻
- **箇所**: [prove-smt.ts](../packages/compiler/src/prove-smt.ts#L997-L1036)
- **対象**: 短絡論理演算 `&&` / `||` の記号実行。
- **問題**: `panic`（`never`）が `Int` 仮変数を作り `rSt.terminated = true` になるが、`(and a_1 panic_3)` / `(or a_1 panic_3)` を出力して Z3 がソート不一致エラーを返し、関数内の全義務が `unknown` 化・キャッシュ破損する。
- **最小修正案**: `joinInto` 後、`rSt.terminated && !st.terminated` なら `&&` は `"false"`、`||` は `"true"` を返す（`+4 LOC`）。
- **放置リスク**: ガード `&&`/`||` + `panic` を含む関数が `--release --strict` に通らず全実行時検査が残る。

### 9. `triad run` キャッシュの推移的 `@triad/*` 取りこぼし・無制限ディスク肥大・ウォーム時 `tsgo` 起動
- **箇所**: [cli.ts](../packages/compiler/src/cli.ts#L180-L337), [L713-L788](../packages/compiler/src/cli.ts#L713-L788)
- **対象**: `.triad-cache/run/<hash>/app.js` のキャッシュキー計算とクリーンアップ。
- **問題**: (a) 入口 `@triad/*` しかハッシュせず内部ファイル（`std/src/{json,url,fake,types}.ts`, `core/src/trap.ts`, `sdl/src/addon-c.ts`）編集時に古いキャッシュに当たる。(b) `pruneCacheDir` を一度も呼ばずディスク肥大。(c) ウォームヒットでも `collectLocalTsGraph` + `session.openForFiles` で `tsgo` を起動（`gzlog/main.ts` で 35.2ms / 46%、`cli.ts` 規模で 294.7ms 浪費）。
- **最小修正案**: キャッシュキー計算を軽量正規表現＋FS 推移 import 走査へ置換し（`(realpath, mtime, size)` 一致時省略・不一致時 SHA-256 の 2 段チェック）、`ts-host.ts` の `findNearestTsconfig` 再利用＋ミス時 `pruneCacheDir` 呼び出し（`-45 LOC`、ウォーム `triad run` 35〜295ms 短縮）。
- **放置リスク**: ウォーム `triad run` が毎回遅く、ディスクを無制限に消費し、`@triad/*` 変更時に古い成果物が走る。

### 10. ランタイム・ブラウザ契約バグ 4 件＋`Port` キューの `O(N^2)` 劣化
- **箇所**: [build-browser.ts](../packages/compiler/src/build-browser.ts#L679), [explain.ts](../packages/compiler/src/explain.ts#L172), [fake.ts](../packages/std/src/fake.ts#L697-L778), [url.ts](../packages/std/src/url.ts#L336-L354), [L490-L492](../packages/std/src/url.ts#L490-L492), [internal.ts](../packages/core/src/internal.ts#L773-L965), [L1883-L2242](../packages/core/src/internal.ts#L1883-L2242)
- **対象**: Browser `--mode=app` の `main` 呼び出し、`FakeNet` / `Url.resolve`、`FakeSpawn` `Port` 転送、`Port` FIFO キュー。
- **問題**: (a) Browser `start()` が `main.length === 0` 分岐のため rest/デフォルト引数付き `main` に `host` を渡さず `undefined` になる（`explain.ts:L172` も Node 限定表現）。(b) `FakeNet.serve({ host: "::1" })` のキー形式が `Url.parse`（`"[::1]"`）と合わず `ECONNREFUSED`＋`#nextPort` が 65535 超で溢れる。(c) `Url.resolve` が `.`/`..` の末尾 `/` を落とし空相対 URL で `#fragment` を残す。(d) `FakeSpawn` の `PACK_PORT_SYMBOL` が `queue`/`waiters` 残存時の `T008` ガードを欠き送信側がメッセージを横取り。(e) `queue.shift()`/`waiters.shift()` が `O(N^2)`（1 万→4 万件で **26〜43×** 遅延）。
- **最小修正案**: 常に `await app.exports.main(host)` 呼び出し＋`explain.ts` 更新（`-1 LOC`）、`FakeNet` 括弧正規化＋ポート上限（`+4 LOC`）、`Url.resolve` 2 点修正（`+2 LOC`）、`FakeSpawn` に `T008` ガード追加（`+3 LOC`）、`Port` キューを head インデックス化＋重複 `checkTrapBus` 削除（`+6 LOC`）。
- **放置リスク**: ブラウザ app・IPv6/URL テスト・`FakeSpawn` 互換が壊れ、大量メッセージでイベントループが詰まる。

---

## 4. 高速化項目（#11〜#16 ＋ 別 AI 採用項目）

### 4.1 ランタイム・生成コードの高速化

1. **Wasm ランタイム・ABI 高速化（`#13` + `A1` + `A3` + `A4` + `A5`系）**
   - **箇所**: [triad_wasm.h](../packages/compiler/src/c/triad_wasm.h#L35-L304), [emit-c-wasm.ts](../packages/compiler/src/emit-c-wasm.ts#L435-L524), [emit-c-types.ts](../packages/compiler/src/emit-c-types.ts#L902-L1201), [emit-c-core.ts](../packages/compiler/src/emit-c-core.ts#L1034-L1039), [wasm-runtime.ts](../packages/compiler/src/wasm-runtime.ts#L325-L347), [L1135-L1221](../packages/compiler/src/wasm-runtime.ts#L1135-L1221), [L2090-L2809](../packages/compiler/src/wasm-runtime.ts#L2090-L2809)
   - **施策**:
     - `triad_realloc`（`A3`/`#13`）の `b == triad_heap_tail` および隣接空きブロックのインプレース拡張＋`bool` 返却 `triad_vec_*_push` 化（`push_grow` **3.0–3.2×**、ピーク RAM **半減**）。
     - スカラー/借用スライス専用直接 Wasm サンク＋20 個の単一 getter を `triad_wasm_ctx_ptr()`（`-75 LOC`）＋キャッシュ済み `Int32Array` `trap_code` 参照へ統合（`call_scalar` **6.5–31×**、`call_slice_small` **7.3–33×**）。オブジェクト/move 引数は安全な 2-phase ABI を維持。
     - `A1`: 汎用呼び出し・コンテナ操作用にインスタンス共有再利用 scratch バッファを導入（JS getter 再入時の `scratchInUse` 時は `allocScratch` へ退避するガード必須）。
     - `A4`: `TRIAD_NO_BUILTIN` 付き `memcpy`/`memset`/`memmove`（`triad_wasm.h:L35-50`）を 8 バイトワード単位処理化（コピー律速部 **3–8×**）。
     - `#13`: `triad_heap_end_bytes` キャッシュ＋`vec_create`/`drop` `static inline` 化（`alloc_small` **-16%**）。

2. **C11 ホットループ・N-API ラッパ・コンパイル時間最適化（`#14` + `A5` + `A6`予算部 + `A7`）**
   - **箇所**: [emit-c-core.ts](../packages/compiler/src/emit-c-core.ts#L645-L784), [L2543-L2579](../packages/compiler/src/emit-c-core.ts#L2543-L2579), [emit-c-napi.ts](../packages/compiler/src/emit-c-napi.ts#L2093-L2568), [triad_core.h](../packages/compiler/src/c/triad_core.h#L299-L346), [triad_napi.h](../packages/compiler/src/c/triad_napi.h#L199-L220), [L627-L810](../packages/compiler/src/c/triad_napi.h#L627-L810), [native.ts](../packages/compiler/src/native.ts#L136-L248)
   - **施策**:
     - `TriadCtx *restrict ctx`＋直接トラップ分岐＋`!fn.unsafe`（かつ `Ptr`/`cCall` 非併用）での独立スライス `restrict`（`t4` **-18.5%**、対 Rust `1.14×`）。
     - `A7`: 不変条件・変異ステップ等がない `for` ループで `bool for_first` を省いた通常 `for` を生成（ループあたり約 6 行削減、ベクタ化促進）。`slice _fill` も `inline` 化。
     - `A6`（予算部）: `triad_ctx_check_budget_alloc`/`realloc` 内の 3 分岐を単一フラグ `if (TRIAD_UNLIKELY(ctx->budget_active))` に集約（5 カウンタ自体は維持）。
     - `A5`/`#14`: `triad_napi_validate_borrows_and_commit` 先頭に `if (borrowed_count <= 1u && moves->len == 0u) return true;` 追加、Phase 1/2 の二重 Slice 解決解消、不要 `napi_typeof`/TLS/Phase-2 省略、64B スタックバッファ化、`isPureSmallLeafFn` で 0 呼び出し export leaf を許容（`call_scalar` **-18%〜-26%**、`call_slice_small` **-14%〜-25%**）。
     - コールド N-API ビルド高速化: `#pragma GCC optimize("O1")` をコールド N-API グルーへ適用（GCC 時間 **-28%〜-59%**）＋開発 `triad test` を `optimize: "O1"` 化（**-38%**。`clang` 優先フォールバックと静的 `triad_napi_rt.o` 化は任意）。

3. **RT 音声 DSP・Host I/O・SDL3 描画高速化（`#15`）**
   - **箇所**: [detmath.ts](../packages/std/src/detmath.ts#L432-L478), [L717-L846](../packages/std/src/detmath.ts#L717-L846), [node.ts](../packages/std/src/node.ts#L508-L583), [browser.ts](../packages/std/src/browser.ts#L259), [url.ts](../packages/std/src/url.ts#L5-L117), [addon-c.ts](../packages/sdl/src/addon-c.ts#L741-L803)
   - **施策**:
     - `detmath.tanh(|x| < 1)` の `expm1dd` を fdlibm `expm1(-2*ax)` へ、`remPio2Medium` の `expField` をべき乗比較へ、`kernelCos` の `chop21` を `Math.floor` スケーリングへ、`frexpParts` の除算を逆数乗算へ変更（`expm1dd`/`expField` 削除 `-15 LOC`、C `-O2` で **6.38×** 高速化・誤差 0）。
     - `std/{node,browser}` の HTTP `.text()` で `Buffer` / `TextDecoder` 使用（**11.9×**）、`url.ts` `encodeUtf8` を事前確保 `Uint8Array` 化。
     - SDL `n_blit_rgba` の `w->tex` を高水位サイズ保持へ変更（毎フレーム GPU 再確保抑止）、`n_draw_text` を 256B スタックバッファ化。

### 4.2 コンパイラ・ツールチェーンの高速化

1. **Frontend `tsgo` IPC・FS 解決・キャッシュ削減（`#11`, `B13`, `B14`, `B17`, `B21`）**
   - **箇所**: [pkg-resolve.ts](../packages/compiler/src/pkg-resolve.ts#L81-L84), [L366-L419](../packages/compiler/src/pkg-resolve.ts#L366-L419), [build-cache.ts](../packages/compiler/src/build-cache.ts#L60-L79), [ts-host.ts](../packages/compiler/src/ts-host.ts#L577-L955), [type-analysis.ts](../packages/compiler/src/type-analysis.ts#L306-L518), [managed-ownership.ts](../packages/compiler/src/managed-ownership.ts#L462-L2370), [strict-check.ts](../packages/compiler/src/strict-check.ts#L1057-L1174), [strict-types.ts](../packages/compiler/src/strict-types.ts#L825-L940), [contracts.ts](../packages/compiler/src/contracts.ts#L127-L165), [mcp.ts](../packages/compiler/src/mcp.ts#L393-L460)
   - **施策**:
     - `checkIsTriadCorePath` の `cache.get` 先行（**-13% / 74–123ms**）、`discoverBundledTriadPackages` プロセス内メモ化（`B14`）、`safeRealpath` のセッション/`TsHostSession` 内 `Map` メモ化（`B13`）。
     - `ts-host.ts` で `project.checker` の読み取り専用 7 メソッドをスナップショット単位でメモ化（`checkFiles` **-24%〜-37%**）、`API` の FS コールバックを仮想ファイル/オーバーレイ存在時のみ遅延登録（**-61ms / -3,500+ IPC**）。
     - `strict-check` の入口 `host.batchGetSymbols` 先行（`runStrictChecks` **-10%〜-45%**）、`type-analysis` の `makeCachedTypePredicate` 適用、`strict-types.ts` 型キーの `WeakMap` メモ化（`B17`, ~5 行）、`managed-ownership` の `getResolvedSignature` 1 回化＆プリミティブ短絡、`createCorePrimitiveResolver` の `@triad/core` 絞り込み、`overlay.ts` で `strict`/`rt` 本体の `overlay-variance` キュー除外。
     - `mcp.ts`（`B21`/`#11`）で余分な `collectLocalTsGraph` 呼び出しを `session.getLoadedFiles()` に置換（**-117ms/回**）し、`trackedDirs` 走査をアクティブプロジェクト配下に限定。

2. **SMT 証明・IR Lowering・Emit 高速化（`#12`, `B15`, `B18`）**
   - **箇所**: [ir-lower.ts](../packages/compiler/src/ir-lower.ts#L2909-L2923), [L3618-L3636](../packages/compiler/src/ir-lower.ts#L3618-L3636), [smt.ts](../packages/compiler/src/smt.ts#L245-L275), [L505-L520](../packages/compiler/src/smt.ts#L505-L520), [prove.ts](../packages/compiler/src/prove.ts#L147-L230), [L498-L680](../packages/compiler/src/prove.ts#L498-L680), [prove-smt.ts](../packages/compiler/src/prove-smt.ts#L1157-L1189), [ir-rt-traps.ts](../packages/compiler/src/ir-rt-traps.ts#L282-L353), [emit-c-core.ts](../packages/compiler/src/emit-c-core.ts#L2470-L2576)
   - **施策**:
     - 範囲内整数リテラルキャスト（`usize(1)`, `u32(0)` 等）の畳み込み（SMT 義務 **-55.4%**＋25 ループの自動不変条件回復、`stage4-b.test.ts:L1122` 更新）。
     - Phase 1 から `(get-info :reason-unknown)` 削除（**5.3×**）、`!exact` の Phase 2 モデル省略（**-23.3%**）、`proveIrModule` から `opts.solver` 渡し（**-48ms**）、`z3-wasm` コンテキストの `(reset)` 再利用（**-24%**）、定数右シフト `>>`/`>>>` の `(div l 2^k)` 化。
     - `B15`/`#12`: `collectDirectCalledFnNames` の `WeakMap` メモ化、関数単位のハッシュキャッシュによる推移 IR JSON 化の段階化＋ストア prune、`trapFreeFns` 不動点の dirty-only 更新。
     - `B18`: `ir-lower.ts` の `checkedBodies.find` を `Map` 化（~4 行）、`emit-c-core.ts` の文単位 `stmtsHaveUnionRead`/`stmtsMayExit` をボトムアップ 1 パス化。

3. **CLI・`test`・`mutate`・`headercheck`・複数ターゲット高速化（`#16`, `B9`, `B10`, `B16`, `B19`）**
   - **箇所**: [cli.ts](../packages/compiler/src/cli.ts#L1-L52), [L840-L1088](../packages/compiler/src/cli.ts#L840-L1088), [test-runner.ts](../packages/compiler/src/test-runner.ts#L390-L1006), [mutate.ts](../packages/compiler/src/mutate.ts#L862-L1747), [mutate-exec-worker.ts](../packages/compiler/src/mutate-exec-worker.ts#L433-L765), [headercheck.ts](../packages/compiler/src/headercheck.ts#L111-L531)
   - **施策**:
     - `B9`/`#16`: `cli.ts` トップレベル import のサブコマンド別動的 `await import(...)` 化（`explain` `232–265 → ~30ms`）。
     - `B16`: `mutate.ts:L1663-1699` の `baselineTests.filter` を `fnId`/`mutantId` 逆引き `Map` 化（~15 行）。
     - `#16`: `findWitness` の `resetInstance()` をエラー/トラップ/リーク時限定へ、`uncachedTasks >= 8` で複数ワーカー並列化；`test-runner.ts` で `--backend=both` 時の managed JS 生成・ステージング共有（`runExclusive` `-25 LOC` 削除、並列実行有無は §7）；`headercheck.ts` の `pkg-config --cflags` 単発化＋spec と `Ptr.sizeOf` の単発 `cc` プローブ化（**2.7×**）＋`fingerprintCIncludes` ホイスト。
     - `B10`（中期）: `cli.ts` 複数ターゲット指定時の `O(N × グラフ全体)` 重複 check/lowering をプロジェクト単位共有へ統合。

---

## 5. 重複・dead code・エッジケース削減項目（#17〜#20 ＋ C27）

### 5.1 スライス別 LOC 削減内訳（確認済み・安全境界遵守）

| スライス / 項目 | 対象ファイル・内容 | 削減見込み | テスト変更 |
| --- | --- | ---: | --- |
| **Frontend `pkg-resolve` 自前レキサー置換**（`#17`） | [pkg-resolve.ts](../packages/compiler/src/pkg-resolve.ts#L545-L1022) の 478 行 TS/JS レキサーを `typescript/unstable/ast/scanner`（`ts-host.ts` へ移動）に置換＋`hasInstalledTriadCore` 等削除 | **`-405 LOC`** | なし |
| **`strict-ir` 重複・dead 削除**（`#16` #5–#9） | `strict-types.ts` 型ペア走査 3 重化・述語統合（`-155`）、`strict-check.ts` `STRICT_ONLY_*` 4 重化・関数解決 3 重化・`ensures` 2 重化（`-160`）、`cdecl.ts` vs `strict-resolve.ts` C-ABI 解析＆検証重複（`-145`）、`ast-utils.ts`/`cdecl.ts`/`strict-calls.ts` 小ヘルパ（`-55`） | **`-515 LOC`** | なし |
| **`emit-test` 重複・dead 削除**（`#14` #8–#9） | `gendesc.ts` vs `mutate.ts` 引数書戻し・`Slice`/`Vec`・native union 統合（`-190`〜`-260`）、dead `resolveSpecifierUrl`/`externalPaths`/ワーカー `capturing` 重複・`JS_TYPE_ONLY_KINDS` 等（`-180`〜`-220`） | **`-370 LOC`**（最大 `-480`） | なし（`index.ts` `emitGenDesc` 維持） |
| **`backends` 重複・dead 削除**（`#15` #5, #7–#8） | N-API pack/unpack/`Handle<T>`/`extendFromBytes` 統合（`-185`）、`wasm-runtime.ts` `createWasmAddon*`/転送統合＆20 getter→1 ptr 統合（`-150`）、`triad_core.h`/`triad_napi.h`（`-38`）、dead `WasmRtAudioKernelSchema` fallback＆`cEnumValue`（`-35`） | **`-370 LOC`**（`backends` 純減 `-275`） | なし |
| **`ir-prover` & Tier 2 残骸（`switch` fallthrough）**（`#17` #7–#9） | Tier 2 で禁止済みの `switch` fallthrough & 非定数 `case`（`strict-body.ts` `-35`, `ir.ts`/`ir-lower.ts`/`prove-smt.ts`/`emit-c-core.ts` `-85`）、dead `MergedObligationsResult`（`-22`）、`prove.ts`/`ir-lower.ts` 重複・`_initBound`・到達不能分岐（`-126`） | **`-268 LOC`** | なし |
| **`overlay` / `build-cli` 残骸・重複**（`#11` #8,#10, `#13` #7,#9, `C27`） | `overlay*`/`managed-ownership`/`variance` の dead ブロック・`strict`/`rt` variance スキップ・算出キー `forAll`/契約追跡削除（`-218`）、`build-common`/`build-node`/`build-browser` 重複＆`getResolvedCallSourcePath`・`triad-worklet.js` ゲート（`-73`）、`wasm.ts` 互換バレル削除（`C27`: `-27`） | **`-318 LOC`** | M1 算出キー `forAll`（`review-frontend.test.ts:L399-420`）または 0 変更 |
| **`@triad/*` パッケージ重複統合**（`#18`, `C22–24`） | `createFetchHttpClient`（`-65`）、`assertValidJs` 4〜5 重統合（`-75`）、`errorToIoError` 3 重統合（`-45`）、`buildSdlLoadOptions` 2 本削除（`-30`）、`DisplaySurface` 描画ガード統合（`-85`）、`@triad/sdl` `RawNativeAddon` `Omit` 化＆フラグ/C 共通化（`-185`）、`core/internal.ts` 転送ウォーカー 3 重統合＋4 export 整理（`-95`） | **`-580 LOC`** | なし（`display` 再 export 維持） |
| **A2 `_filled_zero`/`_create` + `#19` `overlay-any` 保守案** | `emit-c-types.ts` `_create`/`_filled_zero` 畳み込み（`-10`）、`overlay-any.ts` 循環修正＋未テスト 55 行削除（`-55`、積極案で `-170`） | **`-65 LOC`**（最大 `-180`） | 保守案はなし（積極案は 3 テスト緩和） |
| **総計（`mbt-overview.html` 除く）** | 上記合計（A2・`wasm.ts` 込み、重複調整後概算） | **`~-3,050 LOC`**（純減 `~-2,850〜-3,100`） | 最小（上記注記分のみ） |

*(注: `C27` の他ファイルから未参照の過剰 `export` 約 62 名も段階的に内部関数化できるが、行数は減らないため公開 API 互換と合わせて整理対象とする。)*

### 5.2 Nice to have（#19〜#20 ＋ 割愛 4 件）

- **#19 局所バグ・パリティ＆`overlay-any.ts` 簡素化**:
  - `overlay-any.ts:L229` の再帰型サイクル誤検知修正＋`e1004Spans.length === 0` 短絡＋未テスト分岐削除（保守案 `-55 LOC`／テスト無変更、積極案 `-170 LOC`）。
  - `triad_napi.h:L1052-L1080` で C 版 `RtAudioBox.dispose` に `nctx` 検証を付けて Wasm パリティ一致（`review-prover-codegen.test.ts:L1190-L1193` の `if (isWasm)` 削除）、Wasm `renderBoxState`（`wasm-runtime.ts:L3278-L3285`）の `scratchView` キャッシュ化で RT コールバック GC 削減。
  - `std/src/node.ts:L554, L603-L616` で `Trap` 再送出前に `if (!res.destroyed) res.destroy();` を呼びクライアントハング防止。
  - `build-browser.ts:L129` `TriadRtAudioProcessor` に `_initializing` フラグを追加し同時 `__triadWorkletInit` リーク防止。
- **#20 大型 C ヘッダキャッシュ・遅延クローン・巨大ファイル分割**:
  - `build-cache.ts:L645-L665` `fingerprintCIncludes` で 256 KiB 超チェックを `readFileSync` の前に移動し、SDL3 等大型ヘッダをランダム無効化せず `(real, st.size, st.mtimeMs)` ハッシュ化（`review-runtime-build.test.ts:L1633-L1658` 更新）；`tryReclaimStaleLock` を `boolean` 返しにし無意味な二重ロックスピンを削減。
  - `test-exec-worker.ts:L447-L449` で `postMessage` 成功時は `sanitizeCloneable` を飛ばし `catch` 時のみ実行；`mutate.ts:L1550` で非対象ファイルへの `parseSuppressions` をスキップ。
  - 任意構造整理: `managed-ownership.ts`（2,734 LOC）から `managed-spawn-rt.ts`（~380 LOC）、`type-analysis.ts`（2,011 LOC）から `query-type-format.ts`（~230 LOC）を分離し、`getSourceFileOf` を `ast-utils.ts` へ集約。
- **割愛した軽微 4 件**: `arbitrary.ts` の遅延ジェネレータ化、`detmath.ts` `ipio2At` 二分探索、`triad_napi.h:L511` センチネルキャッシュ、`wasm-build.ts:L224` `statSync` 先行確認。

---

## 6. 段階的実装ロードマップ

| フェーズ | 主な対象項目 | 狙い・検証ポイント |
| --- | --- | --- |
| **Phase 1: 必須バグ修正＋即効・無リスク高速化**（**完了** `84526bf..d0ea7a2`） | ・Must fix **#1〜#10** 全件<br>・`#11` 核心（`checkIsTriadCorePath` キャッシュ先行、`host.checker` 7 メソッドメモ化、`B14` `discoverBundledTriadPackages` メモ化、`B17` 型キー `WeakMap`、`B21` MCP `collectGraphSafe` 廃止）<br>・`#12` 核心（Phase 1 `reason-unknown` 削除、リテラル整数キャスト畳み込み、`opts.solver` 渡し）<br>・`A5` borrow `<=1` fast-path、`B9` CLI lazy import、`B16` `mutate` 逆引き Map、`B18` `ir-lower` `Map` 化 & `emit-c-core` 1 パス化 | ・**完了（6 commits: `84526bf..d0ea7a2`）**。C11 UB・`--release` 誤証明・健全性穴・`O(2^d)` emit・キャッシュ破損を解消し、Frontend / SMT / CLI 起動の即効高速化を回収。 |
| **Phase 2: コード大掃除・重複/dead code 削減**（**完了** `2aa455b..1a6a62e`） | ・`#17` コンパイラ内部整理（`pkg-resolve` `createScanner` 置換、`strict-ir`/`emit-test`/`backends`/`ir-prover`/`overlay`/`build-cli` 重複・dead・Tier 2 `switch` fallthrough 残骸削除）<br>・`#18` `@triad/*` 統合＋非オーディオ `triad-worklet.js` `-92 KB` 出力停止<br>・`#19` `overlay-any.ts` 積極簡素化＋再帰サイクル修正、非サンドボックス算出キー `forAll` 削除<br>・`C27` `wasm.ts` 削除＋過剰 `export` 整理、`A2` `_create`/`_filled_zero` 重複統合、Wasm 19 getter→`triad_wasm_ctx_ptr()` 先行統合、`C28` `docs/mbt-overview.html` 削除 | ・**完了（9 code commits `2aa455b..1a6a62e` + docs commit）**。<br>・実測削減: `packages/` 純減 **`-2,024 LOC`**（本番 `packages/*/src/` **`-2,221 LOC`** `+3,123/-5,344`、テスト `+197 LOC`）＋ `docs/mbt-overview.html` **`-2,384 行`**。<br>・[emit-c-wasm.test.ts](../packages/compiler/test/emit-c-wasm.test.ts#L1343-L1375) の循環依存・隔離テスト含む全スイートパス。 |
| **Phase 3: ランタイム・ビルド本格高速化＋仕上げ**（**完了** `cda832a..d486b17`） | ・`#13`＋`A1`＋`A3`＋`A4` Wasm `triad_realloc` インプレース拡張、`triad_heap_end_bytes` キャッシュ、ワード化 `memcpy`/`memmove`/`memset`、直接サンク、`scratchInUse` 共有 scratch、Worklet `_initializing`・`scratchView` キャッシュ（`cda832a`）<br>・`#14`＋`A6`（Option A 単一分岐）＋`A7`＋`#19` C11 `TriadCtx *restrict`・安全 `!fn.unsafe` スライス `restrict`・`bool` 返却 `vec_push`・inline `drop`/`slice_fill`・`for` 正規化・N-API 軽量化＆コールド `-O1` グルー・C `RtAudioBox.dispose` `T003` パリティ（`d420d31`, `d486b17`）<br>・`#11`＋`#16`＋`#20` File Split Option 1（`managed-spawn-rt.ts`・`query.ts`・`ast-utils.ts`）・フロントエンド IPC バッチ＆キャッシュ・単発 `headercheck`（`41d4ab8`）<br>・`#12`＋`B15`＋`B10`＋`#20` 定数右シフト SMT・`WeakMap` ＆ dirty-only `trapFreeFns`・`proveFiles`・大型 C ヘッダ stat キャッシュ（`9fbbe1e`, `08b9ae2`）<br>・`#16`＋`B10`＋`#20` `--backend=both` 共有ステージング＆`Promise.all`・dev `-O1` テスト・遅延 `resetInstance`/`sanitizeCloneable`・`runTestFiles`/`mutateFiles`（`c044956`）<br>・`#15`＋`#19` `detmath` fdlibm `expm1`/べき乗比較/逆数乗算、HTTP ネイティブ UTF-8、SDL 高水位テクスチャ＆スタック `drawText`、`createNodeNet` `Trap` ソケット破棄（`d7b9211`） | ・**完了（8 code commits `cda832a..d486b17`）**。<br>・`pnpm bench:workloads` 実測（対 `27fb76e` ベースライン）：<br>  - Wasm `--release`: `call_slice_small` **`279.0 → 67.0 ns`（4.16×）**、`call_scalar` **`123.5 → 41.0 ns`（3.01×）**、`push_grow` **`3.75 → 1.90 ns`（1.97×）**、`alloc_small` **`56.0 → 45.0 ns`（-19.6%）**、`t3` **`172.0 → 166.0 ms`（0.96× Rust）**<br>  - C `--release`: `alloc_small` **`17.0 → 13.0 ns`（-23.5%）**、`push_grow` **`0.85 → 0.75 ns`**、`call_scalar` **`56.5 → 45.5 ns`（-19.5%）**、`call_slice_small` **`192.0 → 164.0 ns`（-14.6%）**、`t2` **`71.0 → 65.0 ms`（1.01× Rust）**、`t4` **`41.0 → 37.0 ms`（-9.8%）**、`t5` **`68.0 → 60.0 ms`（0.92× Rust）**<br>  - `node bench/workloads/run.ts --quick` 全チェックサム一致（exit 0）、`triad prove --strict --all examples/synth-pad/dsp.ts` 57/57 全件証明。 |

---

## 7. 設計・方針メモ（全件確定・実施済み）

1. **`A6`: `--release` 確保会計** — **確定・実施済み（Phase 3: Option A）**
   - `triad_ctx_check_budget_realloc` の 3 分岐を単一高速分岐 `TRIAD_LIKELY(!ctx->budget_forbid_alloc && (ctx->budget_total_limit & ctx->budget_live_limit) < 0)` に統合し、5 カウンタは `--release` でも無条件維持（`stage3-0.test.ts`・`mbt/asan-replay.ts` および `withAllocBudget` 境界越え確保の健全性のため Option B は不採用）。
2. **`C28`: `docs/mbt-overview.html`（2,384 行）の扱い** — **確定・実施済み（Phase 2）**
   - コード・テストからの参照ゼロのためリポジトリから削除（`-2,384 行`）。
3. **`#19` / `#20`: `overlay-any.ts` 簡素化・算出キー `forAll`・巨大ファイル分割** — **確定・実施済み（Phase 2–3）**
   - Phase 2 で積極簡素化＋算出キー `forAll` 削除を実施。Phase 3 で File Split Option 1（`managed-ownership.ts` → `managed-spawn-rt.ts`、`type-analysis.ts` → `query.ts`、`getSourceFileOf` → `ast-utils.ts`）を循環依存ゼロで実施。
4. **`B19` / `#16`: `test --backend=both` 並列化および `mutate` 単一ワーカー** — **確定・実施済み（Phase 3）**
   - `--backend=both` は親 `tmpDir` 共有ステージング＋`Promise.all` で C/Wasm を並列実行。`mutate` は単一ワーカー＋遅延 `resetInstance()` を維持（複数ワーカー分割は見送り）。
5. **`#14`: コールド N-API ビルド最適化と `CC` 既定値** — **確定・実施済み（Phase 3: Option A）**
   - コールド N-API グルーへの `#pragma GCC optimize("O1")` と dev `triad test` の `optimize: "O1"` を採用。`native.ts` の既定 `CC`（`cc`）は環境互換性のため変更しない。

---

## 8. 検証基準（各 Phase 完了時）

- `pnpm run typecheck` および `pnpm run typecheck:sample` がゼロエラー（無改造 `tsc` 互換維持）。
- `pnpm test`（全ユニット・MBT・回帰テスト）全件パス。
- `--backend=both` 差動テストおよび `emit-c-asan`（ASan + UBSan + LSan）がリーク・UB ゼロでパス。
- `pnpm bench:workloads`（および `node bench/workloads/run.ts --quick`）で C / Wasm の速度回帰がないこと（Phase 3 で目標改善を確認）。

*(Phase 1–3 検証済み範囲: `pnpm run typecheck`, `pnpm run typecheck:sample`, `pnpm test` フルスイート **49/49 files・517/517 tests**（`emit-c-wasm`, `stage2c-diff`, `emit-c-asan`, `mbt-state-machines`, `stage5b2-sdl`, `stage5b2-audio-sdl`, `stage5b2-synth-pad`, `stage5b-browser-app`, `stage5c2-bench-smoke` 含む）全件パス、`node bench/workloads/run.ts --quick` & `pnpm bench:workloads` 全チェックサム一致・大幅高速化確認、`triad prove --strict --all examples/synth-pad/dsp.ts` 57/57 証明。未確認: ネイティブ `z3`/`cvc5` バイナリ（`z3-wasm` で検証）・実機 GUI/オーディオ再生。)*
