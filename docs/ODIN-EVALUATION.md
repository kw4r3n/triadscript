# Odin 言語設計（メモリ管理中心）の TriadScript 導入評価

作成日: 2026-11-28  
ステータス: **評価完了（履歴記録 — §3.1 / §3.2 / §3.4 / §7 対応済み、§3.3 見送り確定）**  
親ドキュメント: [DESIGN-v0.md](DESIGN-v0.md) / [STAGE2-DESIGN.md](STAGE2-DESIGN.md) / [AGENTS.md](../AGENTS.md)

> [!NOTE]
> 本書は Stage 2 完了時点の評価記録です。§3.1（`Arena.mark`/`rewind`・`capacity`/`used`）・§3.2（`TriadCtx` バイト／ピーク／予算計測）・§3.4（`Vec`/`Slice`/`Pool` API 補完＋ゼロ初期化最適化）は Stage 3 Slice 3-0 で実装済み、§7（`Result` 未使用診断 `E2015`）は Stage 5C-2a で実装済み、§3.3（`FixedArray`/`SmallVec`）および §4–§5 の先送り群は Stage 5C-2 で公式見送り確定となりました。後続ステージで `@triad/*` は `@kw4r3n/triad-*` へ改称され、Linux に加え macOS / Windows および `--target=native` をサポートしています。

本書は、システム／データ指向プログラミング言語 **Odin**（https://odin-lang.org/）の設計、特にメモリ管理・コンテナ・エラー抑制機能について、TriadScript の不変条件と Stage 2 完了時点の実コードおよび前身 `szigyr` の実ワークロードに照らして精査し、導入すべきもの・保留するもの・不採用とするものを整理した設計記録です。

---

## 1. 目的と評価軸

[AGENTS.md](../AGENTS.md) および [DESIGN-v0.md](DESIGN-v0.md) に基づき、以下の 5 軸をすべて満たすものだけを採用候補とした。

1. **無改造の標準 `tsc` / VS Code で赤波線ゼロ**: 全ファイルを `.ts` に統一し、新構文・独自演算子・暗黙の呼び出し規約を持ち込まない。
2. **静的メモリ安全性と平坦 Drop の維持**: Rust 風ライフタイム注釈 `'a` なしの二級借用（`E3001`–`E3008`）と、型付き IR による決定的平坦 Drop で UAF・二重解放・リークを静的に防ぐ。
3. **明示的 `Capability` 境界と `"use rt"` ゼロ確保保証**: 暗黙グローバル状態（`E5001`/`E5002`）や `"use rt"` 内の動的確保・Drop・権限持ち込み（`E4004`/`E4006`）を許さない。
4. **C (Node-API / Linux) とフリースタンディング Wasm32 の意味論完全一致**: `--backend=both` の差動検証を保てること（OS 仮想メモリ依存やスタックサイズ差による乖離を持ち込まない）。
5. **実ワークロードでの実益**: `szigyr` の実アプリ（`retouch` / `microdaw` / `gzlog`）とベンチマーク（`t1`–`t5`, `m`）で確認された実課題に効くものだけを採る。

---

## 2. TriadScript 現行メモリモデルの棚卸し（Stage 2 完了時点）

| 構成要素 | 現行の実装 | 現状の強みと具体的なギャップ |
| --- | --- | --- |
| **`Alloc` 権限** | [packages/core/src/index.ts:147-165](../packages/core/src/index.ts#L147-L165), [emit-c-types.ts:241-245,352-360](../packages/compiler/src/emit-c-types.ts#L241-L245), [ir.ts:153,181,204](../packages/compiler/src/ir.ts#L153-L204), [emit-c-wasm.ts:139-294](../packages/compiler/src/emit-c-wasm.ts#L139-L294) | 純コンパイル時権限（C 上はダミー `uint8_t`、IR 未保持）。実確保は C `malloc`/`realloc`/`free` と Wasm 16 B アライン 32 ビン分離フリーリスト。**ギャップ**: 決定論的 OOM（`T006`）注入、ゼロ確保表明、バイト単位のピーク／チャーン計測がない。 |
| **`TriadCtx` 計測** | [emit-c-types.ts:371-381,812-863,985-1135](../packages/compiler/src/emit-c-types.ts#L371-L381), [test-runner.ts:285-351](../packages/compiler/src/test-runner.ts#L285-L351) | `live_allocs` / `live_managed_handles` の生存オブジェクト数差分と `--backend=both` 差動検証が稼働済み。4 確保箇所（`vec_create`, `vec_push` の `realloc`, `pool_create`, `arena_create`）すべてに `(line, col, file)` を受け取り済み。**ギャップ**: バイト数・ピーク・総確保量・リーク発生元の位置報告がない。 |
| **`Arena` / `ArenaBuf<T>`** | [packages/core/src/index.ts:223-241](../packages/core/src/index.ts#L223-L241), [emit-c-types.ts:679-699,1117-1177](../packages/compiler/src/emit-c-types.ts#L679-L699), [strict-calls.ts:651-689](../packages/compiler/src/strict-calls.ts#L651-L689) | 単一固定バッファ＋`offset`＋`gen`＋`id`（`triad_arena` は LP64 で 24 B / wasm32 で 20 B）。`alloc`/`view`/`reset` は `"use rt"` 許可。**ギャップ**: (1) `reset()` のみでネスト関数間の部分巻き戻しができない。(2) `capacity`/`used` がない。(3) 潜在バグ: `triad_arena_reset`（[emit-c-types.ts:1133](../packages/compiler/src/emit-c-types.ts#L1133)）の `uint32_t gen++` がラップ時に `1` へ戻りうる。 |
| **`Pool<T>` / `Handle<T>`** | [packages/core/src/index.ts:201-221](../packages/core/src/index.ts#L201-L221), [emit-c-types.ts:710-729,1031-1115](../packages/compiler/src/emit-c-types.ts#L710-L729) | 単一アラインバッファ（`values`/`gens`/`free_stack`/`used`）に `pool_id` 検証＋飽和 `gen`（[emit-c-types.ts:1107](../packages/compiler/src/emit-c-types.ts#L1107)）を備えた RT 安全な世代ハンドルマップ。**ギャップ**: `clear()` とゼロ確保の生存要素走査 API がなく、`triad_pool` が `alloc_bytes` を保持していない。 |
| **`Vec<T>` / `Slice<T>`** | [packages/core/src/index.ts:177-199](../packages/core/src/index.ts#L177-L199), [emit-c-types.ts:944-1029](../packages/compiler/src/emit-c-types.ts#L944-L1029), [strict-calls.ts:582-604](../packages/compiler/src/strict-calls.ts#L582-L604) | `pop`/`clear` は `"use rt"` 許可、`push` のみ `E4004` 禁止。`Vec.create` は最小容量 `4`（[emit-c-types.ts:986](../packages/compiler/src/emit-c-types.ts#L986)）。**ギャップ**: `capacity`・`reserve`・RT 安全 `tryPush`・O(1) `swapRemove`・一括コピー（`Slice.copyFrom` / `Vec.extendFromSlice`）・定数ゼロの `calloc`/`memset` 最適化がない（[retouch/kernels.szigyr:391-398](../../szigyr/examples/retouch/kernels.szigyr#L391-L398), [gzlog/parse.szigyr:31-44](../../szigyr/examples/gzlog/parse.szigyr#L31-L44), [t4.szigyr:36,71-73](../../szigyr/bench/workloads/t4/t4.szigyr#L36-L73)）。 |
| **インライン固定配列** | [strict-resolve.ts:566-568](../packages/compiler/src/strict-resolve.ts#L566-L568), [strict-types.ts:155-173,246-278](../packages/compiler/src/strict-types.ts#L155-L173), [strict-calls.ts:332](../packages/compiler/src/strict-calls.ts#L332), [wasm-build.ts:44-46](../packages/compiler/src/wasm-build.ts#L44-L46) | 配列/タプル型は `E4002` 禁止。`isOwnedStrictType` がムーブ/借用管理とヒープ Drop・`rt` 禁止を一体化。Wasm スタックは 1 MiB 固定（`--stack-first -z stack-size=1048576`）。**ギャップ**: 小さな固定バッファ（[microdaw/dsp.szigyr:51-55](../../szigyr/examples/microdaw/dsp.szigyr#L51-L55) の 4 `voices`/16 `steps`、[m.szigyr:1-10](../../szigyr/bench/workloads/m/m.szigyr#L1-L10) の `alloc_small` 16 要素・Wasm 1,661 ns/op）がすべてヒープ `Vec` 強制され、`"use rt"` 内で作れない。 |

---

## 3. Tier 1: 導入する価値が高い設計（採用推奨）

### 3.1 `Arena` のスコープ付きチェックポイント巻き戻し（`mark` / `rewind`）＋ `capacity` / `used`

- **Odin の参照元**: `core:mem` / `core:mem/virtual` の `arena_temp_begin` / `arena_temp_end`（`Arena_Temp` ウォーターマーク）。
- **解決する実問題**:
  - 親関数で `Arena` 上に長期バッファ（例: [retouch/kernels.szigyr:170-198](../../szigyr/examples/retouch/kernels.szigyr#L170-L198) の `srcRgb`, `lowRgb`）を保持したまま、子関数や反復内で同じ `Arena` から作業バッファを確保・回収したいとき、現行の `reset()` では親の `ArenaBuf` まで `T012` 無効化されてしまう。
  - （注: 寿命が完全に独立な「長期データ」と「1 フレーム／1 コールバック末尾の一時データ」の分離だけなら、言語拡張なしの `arena: Mut<Arena>` ＋ `scratch: Mut<Arena>`（末尾で `scratch.reset()`）の 2 本立て運用も有効である。）
- **設計上の 2 つの重要制約と解決策**:
  1. **素朴なオフセット巻き戻しは UB の原因になる**: `Copy` 値である `ArenaBuf<T>` が子スコープから脱出し、巻き戻し後の領域へ別型（例: `Result`/`taggedUnion`/`bool`）を再確保すると、現行 `view` 検査（`buf.gen == a->gen && end <= a->offset`, [emit-c-types.ts:1163-1168](../packages/compiler/src/emit-c-types.ts#L1163-L1168)）を通過し **型混同（C UB）** を起こす。→ **固定深度の 64-bit 単調増加エポックスタック（O(1)）** が必須。
  2. **排他借用（`E3005`）への適合**: [strict-ownership.ts:684-690](../packages/compiler/src/strict-ownership.ts#L684-L690) により、`fn(scratch.view(buf), scratch)` のように同一 `Arena` の `Slice` ビューと `Mut<Arena>` を同一呼び出し引数へ並べることは `E3005` で禁止される。したがって **`Arena` を共有するネスト関数へは `ArenaBuf<T>`（`Copy`）＋ `Mut<Arena>` を渡す**（末端カーネル呼び出し時だけ `scratch.view(...)` を並べて既存 `T013` 非重複検査を効かせる）のが TriadScript の正規イディオムとなる。
- **バッファ先頭メタデータ方式の C レイアウト（値型肥大ゼロ）**:
  - `epoch_at[16]` を `triad_arena` 値型へ直埋めせず、`Pool` 同様に単一 `malloc(TRIAD_ARENA_HEADER_SIZE + cap)` バッファの先頭へ 16 B アラインで配置する。Linux LP64 の `malloc` と Wasm `triad_malloc`（[emit-c-wasm.ts:190,203](../packages/compiler/src/emit-c-wasm.ts#L190-L203)）はどちらも 16 B アラインを保証するため、`raw + 144` は 16 B アラインを維持できる。
  ```c
  #define TRIAD_ARENA_MAX_DEPTH   16u
  #define TRIAD_ARENA_HEADER_SIZE 144u  // sizeof(triad_arena_meta) == 136 -> 16B align

  typedef struct {
    uint64_t next_gen;                         // 単調増加 64-bit（emit-c-types.ts:1133 のラップバグを解消）
    uint64_t epoch_at[TRIAD_ARENA_MAX_DEPTH];  // 各 mark 深度の有効エポック
  } triad_arena_meta;

  typedef struct {
    uint8_t *raw;     // NULL = moved/dropped; 要素本体は raw + TRIAD_ARENA_HEADER_SIZE
    uint32_t cap;
    uint32_t offset;
    uint32_t depth;   // 0 .. TRIAD_ARENA_MAX_DEPTH - 1
    uint32_t id;
  } triad_arena;      // 現行と同じ 24 B (LP64) / 20 B (wasm32) を維持

  typedef struct { uint32_t arena_id; uint32_t offset; uint32_t len; uint32_t depth; uint64_t gen; } triad_arenabuf;
  typedef struct { uint32_t arena_id; uint32_t offset; uint32_t depth; uint64_t gen; } triad_arenamark;
  ```
  - **動作仕様**:
    - `alloc`: 現在の `(depth, meta->epoch_at[depth])` を `ArenaBuf` に刻印する。
    - `mark()`: `depth + 1 >= TRIAD_ARENA_MAX_DEPTH` なら `undefined` を返す。そうでなければ `depth++`, `meta->epoch_at[depth] = ++meta->next_gen` として `ArenaMark` を返す。
    - `rewind(m)`: `m.arena_id == id && m.depth > 0 && m.depth <= depth && meta->epoch_at[m.depth] == m.gen` を検証（不一致なら `T012`）。`offset = m.offset; depth = m.depth - 1;`。
    - `view(buf)`: `buf.depth <= depth && meta->epoch_at[buf.depth] == buf.gen` を O(1) 検証（不一致なら `T012`）。
    - `reset()`: `offset = 0; depth = 0; meta->epoch_at[0] = ++meta->next_gen;`。
  - **早期 `return` 耐性**: `rewind` を忘れて関数を抜けても安全（エポック検証により UAF／型混同が起きず、外側の `rewind`/`reset` で内側エポックは一括回収される）。ループ内で忘れた場合も `MAX_DEPTH` 到達で決定的に `undefined` を返す。
- **`tsc` 互換 API と層境界**:
  - `Arena`: `readonly capacity: usize` / `readonly used: usize` / `readonly remaining: usize`（全層許可）、`mark(): ArenaMark | undefined` / `rewind(mark: ArenaMark): void`（`alloc`/`view` と揃えて `strict`/`rt` 専用、`managed` では `E4001`）。`ArenaMark` は `Copy` で `===` 比較可能（`arenaBuf` 同様に [emit-c-core.ts:1198](../packages/compiler/src/emit-c-core.ts#L1198)、[emit-c-napi.ts:727,1040](../packages/compiler/src/emit-c-napi.ts#L727), [emit-c-wasm.ts:315](../packages/compiler/src/emit-c-wasm.ts#L315), [wasm-runtime.ts:763,926,1060](../packages/compiler/src/wasm-runtime.ts#L763) にも追従させる）。
- **導入推奨時期**: **Stage 2.5 / Stage 3 前半**。

---

### 3.2 `TriadCtx` ベースの確保トラッキング・リーク箇所報告・予算/OOM テスト

- **Odin の参照元**: `core:mem.Tracking_Allocator`（リーク箇所・バイト数追跡）＋ `nil_allocator` / `panic_allocator`（確保禁止・予算超過トラップ）。
- **解決する実問題**:
  1. 現行 `live_allocs` は個数のみのため、確保サイズやピーク、ループ内の「確保→即解放」チャーンを検知できない。
  2. `Vec`/`Pool`/`Arena` の OOM パス（`T006`）や「OOM トラップ巻き戻し時に既に確保済みの他スロットがリークしないか」を決定論的にテストできない。
  3. `strict_internal_live !== 0` や `managed` の `.dispose()` 忘れ検出時に、どの確保がリークしたか `file:line:col` が分からない（特に ASan が使えない Wasm バックエンドで重要）。
- **vtable 不要・ライフタイム完全安全・C64/Wasm32 一致の設計**:
  - **計測対象 4 箇所すべて**（`vec_create` [emit-c-types.ts:991](../packages/compiler/src/emit-c-types.ts#L991), `vec_push` の `realloc` [L1010](../packages/compiler/src/emit-c-types.ts#L1010), `pool_create` [L1059](../packages/compiler/src/emit-c-types.ts#L1059), `arena_create` [L1125](../packages/compiler/src/emit-c-types.ts#L1125)）は既に `(line, col, file)` を受け取っている。`triad_pool` に `uint32_t alloc_bytes` を保持（または解放時に同一式で再計算）し、3 コンテナの `drop` で `live_bytes` を正確に減算する。
  - **C64/Wasm32 差動一致**: 要素がポインタを含まない `Copy` 型のみのため、`Arena` 内部ヘッダ（144 B）と Wasm ホストマーシャリング用 `triad_wasm_alloc` を除いた**論理要求バイト数**を計測すれば x86_64 C と wasm32 で完全一致する。
  - `TriadCtx` 追加フィールド:
    - `int64_t live_bytes; int64_t peak_bytes;`
    - `uint64_t total_allocs; uint64_t total_alloc_bytes; uint64_t total_reallocs;`
    - `int64_t budget_live_limit;`（`-1` = 無制限、超過時 `T006`）
    - `int64_t budget_total_limit;`（`-1` = 無制限、`total_alloc_bytes` 増分超過で `T006` — **解放→再確保チャーンも予算 `0` で確実に捕捉**）
  - **リーク発生箇所の記録**: テストビルド専用 `#ifdef TRIAD_TRACK_ALLOCS`（将来の `--release` では除外）で軽量テーブル `(ptr, bytes, file, line, col)` を持ち、`strict_internal_live !== 0` や未解放ハンドル発生時に NDJSON レポートへ確保箇所を出力する。
  - **`@triad/core` `Test` 拡張 API と必須結合箇所**:
    - `t.allocStats(): AllocStats`（`{ liveAllocs, liveBytes, peakBytes, totalAllocs, totalAllocBytes, totalReallocs }`）
    - `t.withAllocBudget(opts: number | { maxLiveDelta?: number; maxTotalBytes?: number }, fn: () => void): void`（入口時点の `live_bytes`/`total_alloc_bytes` からの**相対上限**を設定し、`finally` で復元する。テスト前段で大きな入力 `Vec` を構築した上でも `t.withAllocBudget(0, () => hotFn(input))` が自然に書ける）
    - **実装時の必須結合箇所 3 点**:
      1. [test-runner.ts](../packages/compiler/src/test-runner.ts) から `Test` へ `nativeMod` の統計／予算フックを注入する（純 `managed` ファイルでは全項目 `0` / no-op）。
      2. [managed-ownership.ts:186-213](../packages/compiler/src/managed-ownership.ts#L186-L213) の `isSyncExemptCallback` に `t.withAllocBudget` を追加する（未追加だと外側の所有ハンドルを参照するクロージャが `E3007` で拒否される）。
      3. [emit-managed.ts:60-66](../packages/compiler/src/emit-managed.ts#L60-L66) の `TEST_METHOD_ARITY` へ `withAllocBudget`（arity `2`）を登録する。
  - **なぜ `Alloc` インスタンスごとのクォータは入れないか**: `Alloc` は IR にすら渡らないゼロコスト権限トークンであり、`Vec.push` も `Alloc` 引数を取らないため。サブシステム分離は Stage 3 の `Spawn`（isolate 分離＝独立 `TriadCtx`）が担う。
- **導入推奨時期**: **Stage 2.5 / Stage 3 前半**。

---

### 3.3 スタック／インライン固定容量コンテナ（`FixedArray<T, N>` / `SmallVec<T, N>`）

- **Odin の参照元**: 固定長配列 `[N]T` および 固定容量動的配列 `[dynamic; N]T`（旧 `core:container/small_array.Small_Array(N, T)`）。
- **解決する実問題**:
  1. [microdaw/dsp.szigyr:51-55,124-127](../../szigyr/examples/microdaw/dsp.szigyr#L51-L127) の `voices`（常に 4 要素）や `steps`（常に 16 要素）がヒープ `Vec` を強いられ、境界ガード（`if (n === 0) return;`）まで必要になっている。
  2. [m.szigyr:1-10](../../szigyr/bench/workloads/m/m.szigyr#L1-L10)（`alloc_small` 16 要素、Stage 1 ベンチで C 51 ns / Wasm 1,661 ns、[bench/workloads/README.md:76](../../szigyr/bench/workloads/README.md#L76)）の作業配列が、インライン `SmallVec<u32, 16>` なら **ヒープ確保ゼロ** になる。
  3. `"use rt"` 内でフィルタタップ・小作業スタックをヒープ確保なしで持てる。
- **`tsc` 互換 API（赤波線ゼロ・`Alloc` 不要・`"use rt"` 許可）**:
  ```ts
  export interface FixedArray<T, N extends number> extends Slice<T>, Disposable {
    readonly length: N; // strict/rt 内部の式型は usize、SMT には定数 N を伝達
    readonly __triadFixedArray: true;
    dispose(): void;
  }
  export interface SmallVec<T, N extends number> extends Slice<T>, Disposable {
    readonly capacity: N;
    tryPush(x: T): boolean; // 容量超過時は false（ヒープ確保・トラップなし）
    pop(): T | undefined;   // SmallVec<Option>.pop() は Vec 同様 E4002 禁止
    swapRemove(i: usize): T;
    clear(): void;
    dispose(): void;
  }
  // FixedArray.filled<Voice, 4>(silentVoice()), SmallVec.create<i32, 64>() — Alloc 不要
  ```
  - 両型とも `Ref<Slice<T>>` / `Mut<Slice<T>>` へゼロコピーで暗黙借用できるようにすれば、**コンパイラに定数ジェネリック関数（`fn<N extends number>`）を持ち込まずに**既存の `Slice` ベース関数群を再利用できる。
- **コンパイラ内部で必要な変更点（設計コストの正確な見積り）**:
  1. **型述語の 3 値分離**: 既存の `isCopyStrictType`（[strict-types.ts:246-278](../packages/compiler/src/strict-types.ts#L246-L278)）に加え、現在の `isOwnedStrictType`（[L164-L173](../packages/compiler/src/strict-types.ts#L164-L173)）を **`isMoveOnlyStrictType`（ムーブ・`Ref`/`Mut` 管理対象）** と **`needsDropStrictType`（ヒープ解放要・`"use rt"` `E4004` 禁止・`live_allocs` 対象）** へ分離する。併せて [strict-calls.ts:332](../packages/compiler/src/strict-calls.ts#L332) の `OwnedStruct.create` の一律 `rt` 禁止も `!needsDropStrictType(target)` なら許可へ緩和する。
  2. **定数長 `N` 解決と Wasm 1 MiB スタック保護**: [strict-resolve.ts:552-579](../packages/compiler/src/strict-resolve.ts#L552-L579) で正整数リテラル型 `LiteralTypeNode`（`N >= 1` 必須：ISO C11 では長さ 0 配列 `E data[0]` が違法）および `typeof CONST_N`（`as const` は `E1005` で既に許可済み）を解決する。Wasm のスタックは `--stack-first -z stack-size=1048576`（**1 MiB 固定**, [wasm-build.ts:44-46](../packages/compiler/src/wasm-build.ts#L44-L46)）で超過時に回復不能な Wasm OOB トラップになるため、インライン上限（例: `N * sizeof(T) <= 65536`、ネスト `OwnedStruct` 合計含む、`E4002` で `Vec`/`Arena` へ誘導）を静的に強制する。
  3. **IR と `managed` 境界の `Slice` 親解決の一般化**:
     - [ir.ts:167,177,277,285](../packages/compiler/src/ir.ts#L167-L285) の `isVec: boolean` を `targetKind: "slice" | "vec" | "fixedArray" | "smallVec"` へ一般化する。
     - [emit-c-napi.ts:1299-1310](../packages/compiler/src/emit-c-napi.ts)、[emit-c-wasm.ts:449-457](../packages/compiler/src/emit-c-wasm.ts#L449-L457)、[emit-c-handles.ts:137-139](../packages/compiler/src/emit-c-handles.ts#L137-L139) は現在「`managed` `Slice` ハンドルの親は必ず `Vec<E>`」とハードコードしている。`TriadHandle` / `WasmHandleState` に親種別を持たせ、`FixedArray`/`SmallVec` からの `borrowSlice` および `Slice` 引数渡しを統一解決する。
- **導入推奨時期**: **Stage 3 後半**（RT / AudioWorklet 整備と同時期）。

---

### 3.4 既存コンテナ（`Vec`/`Slice`/`Pool`）のデータ指向 API 補完＋ゼロ初期化エミッタ最適化

- **Odin の参照元**: `unordered_remove`、`copy(dst, src)`、`append(&dst, ..src)`、`reserve`、`handle_map` クリア・走査、ゼロ初期化の徹底。
- **具体的な追加項目（すべて `tsc` 完全互換・低コスト）**:
  1. **`Vec<T>.capacity: usize`**: `Pool` との対称性確保。`Vec.create(alloc, cap)` の最小容量 `4`（[emit-c-types.ts:986](../packages/compiler/src/emit-c-types.ts#L986)）を C/Wasm 共通仕様として明文化する。
  2. **`Vec<T>.tryPush(x: T): boolean`**: `v->len < v->cap` のときだけ追加し `realloc` しない。ゼロ確保・`"use rt"` 許可（既存の `pop`/`clear` と合わせ、事前確保済み `Mut<Vec<T>>` を RT バッファとして完結）。
  3. **`Vec<T>.reserve(minCap: usize): void`**: `Vec.push` 同様に `Alloc` 引数なし・`strict`/`managed` 専用（`"use rt"` は `E4004`）。`minCap > v->cap` 時に 1 回で拡張。
  4. **`Vec<T>.swapRemove(i: usize): T`**: Odin `unordered_remove` 相当。O(1)・ゼロ確保・`"use rt"` 許可・範囲外 `T002`（`Vec<Option<T>>` でも安全）。`len` が縮むため `managed` ハンドル側（[emit-c-napi.ts:1418-1449](../packages/compiler/src/emit-c-napi.ts) 同様）では **`slice_epoch` インクリメントが必須**。
  5. **`Slice<T>.copyFrom(src: Ref<Slice<T>>): void` ＋ `Vec<T>.extendFromSlice(src: Ref<Slice<T>>): void`**:
     - [retouch/kernels.szigyr:391-398](../../szigyr/examples/retouch/kernels.szigyr#L391-L398)（`clonePixels`）や [gzlog/parse.szigyr:31-44](../../szigyr/examples/gzlog/parse.szigyr#L31-L44)（`copySlice`, `appendSlice`）の手動コピーを置き換える。
     - `copyFrom`: 長さ不一致は `T002`。既存の `sliceOverlapGroups`（[strict-ownership.ts:110-139](../packages/compiler/src/strict-ownership.ts#L110-L139)）はユーザ関数呼び出し（`IrExpr.call`）専用でコンテナメソッドには発火しない。また C11/UBSan では `len == 0` でも `memcpy(NULL, NULL, 0)` が UB となり、空 `ArenaBuf` は `ptr = NULL` を返す（[emit-c-types.ts:1172](../packages/compiler/src/emit-c-types.ts#L1172)）。したがって **`triad_slice_N_copy_from` 内で `len > 0u` ガード＋`triad_ranges_overlap` による `T013` トラップ（または `memmove`）** を実装し、`strict`/`rt`/`managed` 全層で UBSan 安全性を保証する。
     - `extendFromSlice`: `strict`/`managed` 専用（`"use rt"` は `E4004`）。必要容量を 1 回確保して一括コピー（`v.extendFromSlice(v)` は `strict` で `E3005`、`managed` で重複検査）。
  6. **`Pool<T>.clear(): void` ＋ ゼロ確保生存要素カーソル走査**:
     - `clear()`: O(cap)・`"use rt"` 許可。使用中スロットのみ `used[i] = 0` とし、`gens[i] < UINT32_MAX` のときだけ `gens[i]++` して `free_stack` へ戻す（既存の飽和リタイア不変条件 [emit-c-types.ts:1107](../packages/compiler/src/emit-c-types.ts#L1107) を厳守）。
     - 生存走査: `firstHandle(): Handle<T> | undefined` / `nextHandle(h: Handle<T>): Handle<T> | undefined`（`h.pool_id === p->id` 検証のうえ `h.index + 1` から走査し、走査中の `remove(h)` にも対応可能にする）。ゼロ確保・`"use rt"` 許可・`for..of` 非依存。
  7. **コンパイル時全ビットゼロ初期値の `calloc`/`memset` 自動最適化**:
     - 対象: `Vec.filled(alloc, len, zeroExpr)`, `arena.alloc(len, zeroExpr)`, **`Slice.fill(zeroExpr)`**（[t4.szigyr:36,71-73](../../szigyr/bench/workloads/t4/t4.szigyr#L36-L73) 等）。
     - **安全性ルール**: `Result`（[emit-c-types.ts:746](../packages/compiler/src/emit-c-types.ts#L746)）と `taggedUnion`（[L758](../packages/compiler/src/emit-c-types.ts#L758)）は `tag == 0` を未初期化／ムーブ済みセンチネルに使うため、無制限の `zero<T>()` API は設けない。代わりにエミッタ側 `isAllBitsZeroIrExpr(e)` で有効な初期値が全ビットゼロか判定する（`false`, `0` ただし **`!Object.is(v, -0)` 必須**, `0n`, `strLit`, `strLitUnion[0]`, `optionNone`, 全フィールド全ビットゼロの非タグ付き `recordLit` のみ許可）。
     - Wasm バックエンド（[emit-c-wasm.ts:200-255](../packages/compiler/src/emit-c-wasm.ts#L200-L255)）では再利用フリーブロックが非ゼロのため `triad_calloc`（`memset`）を用意し、`WASM_CFLAGS`（[wasm-build.ts:29-39](../packages/compiler/src/wasm-build.ts#L29-L39)）への `-mbulk-memory` 導入も併せて評価する。
- **導入推奨時期**: **Stage 2.5 / Stage 3 前半**。

---

## 4. Tier 2: 条件付き保留（Stage 4–5 の実需検証後に判断）

> **Stage 5C-2 最終トリアージ結果（確定 ADR・Stage 5 完了: [STAGE5-DESIGN.md §10.3](STAGE5-DESIGN.md#103-先送り機能-7-群の正式トリアージ-adr)）**:
> - **`@(require_results)`（`Result<T, E>` 未使用診断）** → **採用確定（`E2015`・Stage 5C-2a `5a0d6fc` で実装）**
> - **`FixedArray<T, N>` / `SmallVec<T, N>`（§3.3）** → **正式見送り確定（Gate 2 / Stage 5C-2b・言語コア凍結）**: `27fb76e` 実測で Wasm `alloc_small` が `56.00 ns`（dev `70.00 ns`）、C/Wasm `t1`–`t5` が `0.92x`–`1.43x` 対 `rust-same`（C `push_grow` `0.85 ns` で Rust 同等）に達し、`examples/{gzlog,web-synth,synth-pad}` でも未充足需要がないため、コンパイラ大改修コストに対し不要と判断。
> - **残る保留項目（`#soa` / `SoaVec`, `Distinct`, `bit_set` / `BitSet`, `GrowArena`, `sizeOf`, および [STAGE3-DESIGN.md §4](STAGE3-DESIGN.md#L103-L104) の `OwnedCell` / `managed` 直接コンテナ生成）** → **正式見送り確定（Stage 5 スコープ外）**

| 機能（Odin 由来） | TriadScript での `tsc` 互換案 | メリット | 保留理由・再評価トリガー |
| --- | --- | --- | --- |
| **`#soa`（Structure of Arrays）** | `SoaVec<T>` / `SoaSlice<T>`（単一バッファに列別アライン配置、`v.col("x")` が `Slice<T["x"]>` を O(1) 返却）。 | 並列 `Vec` 間の長さ一致を型レベル保証し、構造体配列パディングも解消。 | 所有権（列別非重複 `col("x")` vs `col("y")`）・IR・C/NAPI/Wasm 全層へ波及。まず `OwnedStruct` の手動 SoA で運用し、Stage 4–5 の移植で実需確認後に検討。 |
| **`@(require_results)`（戻り値無視禁止）** | 新構文なし。[overlay.ts](../packages/compiler/src/overlay.ts) / [strict-body.ts](../packages/compiler/src/strict-body.ts) で **`Result<T, E>`（および任意で `ArenaMark`）を返す式文の黙殺**を `E2002` 系診断で禁止（明示破棄は `void expr`）。 | `throw` 禁止言語で `Result` 握り潰しは代表的不具合。既存 `E2002`（未 `await` `Promise`）と同構造で低コスト。 | メモリ管理本体ではないため Stage 3–4 の診断改善フェーズで導入判断。 |
| **`distinct` 型** | `type Distinct<T, Tag extends string> = T & { readonly __triadDistinct: Tag }`＋ wrap/unwrap ヘルパ（C 上は基底スカラーへ消去）。 | `EntityId`/`NodeIdx` 等の取り違えを静的防止。 | TS 上で算術結果が `number` に広がる制約がある。コンテナハンドルは `Handle<T>`/`ArenaBuf<T>` で区別済み。 |
| **`bit_set[Enum]`** | `BitSet<K extends string>`（`strLitUnion` ベース、最大 32/64 種を `u32`/`u64` へコンパイル）。 | ビットフラグ操作の簡潔化と `T009` シフトミス防止、RT 安全・`Copy`。 | 基盤機能ではない。Stage 5 `@triad/std` 整備時に検討（可変長は `Vec<u64>` 上の純 `@triad/std` で可）。 |
| **拡張可能アリーナ（`vmem.Arena(.Growing)`）** | `strict` 専用の別型 `GrowArena`（チャンク連結）。固定 `Arena` とは分離。 | 上限サイズ予測不能なパーサ等での利便性。 | 固定 `Arena` を自動拡張にすると `"use rt"` で使えなくなる（`E4004`）。Stage 5 アプリ移植で需要実証後に別型検討。 |
| **`size_of(T)` / `align_of(T)` 相当** | `Arena.bytesFor<T>(len)` または `Copy` 型限定 `sizeOf<T>()`。 | [retouch/types.szigyr:49-54](../../szigyr/examples/retouch/types.szigyr#L49-L54) の `+ 128` 等の手計算解消。 | C ABI レイアウトが言語意味論へ露出する（`Copy` 型は LP64/wasm32 一致だが他 ABI で差異余地）。`Arena.used`/`capacity` 導入後に依然不便なら検討。 |

---

## 5. Tier 3: 不採用とする設計（不変条件との衝突・重複）

1. **暗黙の `context` システム（`context.allocator`, `context.temp_allocator`, `logger` 等）**: [DESIGN-v0.md §3, §6](DESIGN-v0.md#L116-L126) の明示的 `Capability` 渡し（`E5001`/`E5002`/`E4006`）と `triad query` の静的監査性を破壊し、標準 `tsc` でも表現不能。→ 明示引数 `alloc: Alloc` / `scratch: Mut<Arena>` ＋ Tier 1（`mark`/`rewind`）で代替する。
2. **`runtime.Allocator` vtable による汎用カスタムアロケータ（`Vec` を `Arena` に載せる等）**: Rust `'a` ライフタイムを持たない TriadScript では、`Arena` 上に確保した `Vec` が関数戻り値や `managed` ハンドルへ脱出した瞬間に **Use-After-Free** となる。加えて全コンテナ肥大・間接呼び出し・`Arena` 上での `Vec.push` 断片化・SMT 不透明化を招く。→ 独立所有コンテナ＋世代検査ハンドルを維持し、計測・予算制御は Tier 1（`TriadCtx`）で安全に実現する。
3. **手動メモリ管理（`free`/`delete`）＋ `defer`（RAII/Drop 廃止）、および Odin 構造体 `using`**: AI 生成コードでの UAF・二重解放・リークを静的に防ぐ平坦 Drop を捨てる理由がなく、副作用資源は既に `using`/`await using` へ分離済み。`defer` と構造体 `using` は標準 `tsc` 非互換。
4. **OS 仮想メモリ予約アリーナ（`core:mem/virtual` `.Static` / `mmap` 遅延コミット）**: Wasm32 リニアメモリに `PROT_NONE` 予約・ページ単位遅延コミットがなく、必須要件の C vs Wasm 完全一致（`--backend=both`）と両立しない。
5. **`#no_bounds_check`（局所境界検査無効化）**: AI に安全弁解除のエスケープハッチを与えるべきでない。TriadScript は既に IR `checked: boolean`（[ir.ts:90,99,168,278](../packages/compiler/src/ir.ts#L90-L178)）を持ち、Stage 4 SMT `prove` で証明済みチェックだけを `--release` で安全除去する上位設計を採用している。
6. **未初期化宣言（`---`）**: C UB・旧メモリ内容漏洩・C/Wasm 差分の温床。速度は Tier 1 の全ビットゼロ `calloc`/`memset` 最適化と Clang DSE で回収する。
7. **標準 `tsc` 赤波線を出す独自構文（`or_return`, 配列演算子オーバーロード, `.xyzw` swizzle, `matrix[R,C]`, `#packed`）**: [AGENTS.md §2](../AGENTS.md#L15-L20) 違反（`#packed` はさらに UBSan 非アライン UB と衝突；C ABI 構造は `*.c.d.ts` + `headercheck` 担当；`or_else` は既存 `??` で対応済み）。
8. **`handle_map` / `xar` / `queue` のコンパイラ組み込み再発明**: `Pool<T>` + `Handle<T>` が既に `pool_id` 検証付き世代ハンドルマップ（Tier 1 の `clear`＋走査で完結）。`xar`（要素移動回避）は二級借用（`E3004`）により内部要素ポインタを保持できない TriadScript では不要。単一スレッド `Deque` は `@triad/std` 純実装で十分（クロススレッドは Stage 3 `Ring` 担当）。

---

## 6. Stage 4 SMT `prove` への影響とロードマップ接続

前身 `szigyr` の [prove.ts:1838-1922](../../szigyr/packages/compiler/src/prove.ts#L1838-L1922) を確認した結果、TriadScript の SMT 証明器はコンテナを**抽象整数長 `len:<id>`** のみでモデル化しており（`T011`/`T012`/`T006` 自体は SMT 対象外）、Tier 1 全 4 項目の SMT エンコーディング追加量は純 `QF_LIA` で合計約 35 行に収まる。

- **`Arena.mark` / `rewind`**: **0 行**（`ArenaBuf.length` のモデルに影響しない）。
- **`FixedArray<T, N>`**: **約 5 行（正の効果大）**。`len` が定数 `N` となるため、`microdaw` 等の固定ループで `requires` なしに `T002` 除去が可能になる。
- **`SmallVec<T, N>`**: **約 15 行**。`0 <= len <= N`、`tryPush` の返値条件 `ok <=> curLen < N` と長さ遷移を `QF_LIA` で記述。
- **`Vec.tryPush` / `swapRemove` / `reserve` / `Slice.copyFrom` / `Pool.clear`**: **合計約 15 行**（`swapRemove` に `T002`＋`len - 1`、`copyFrom` に `dst.len == src.len`、`Pool.clear` に `len = 0`、`reserve` は長さ不変）。

| 時期 | 接続する採用項目・作業 |
| --- | --- |
| **Stage 2.5 / Stage 3 前半** | 3.1 `Arena.mark`/`rewind`（先頭エポックスタック＋`uint32_t gen` ラップバグ修正）・`capacity`/`used`、3.2 `TriadCtx` 計測・リーク位置報告・`t.withAllocBudget`、3.4 `Vec`/`Slice`/`Pool` API 補完＋ゼロ初期化最適化 |
| **Stage 3 後半（RT / AudioWorklet 期）** | 3.3 `FixedArray<T, N>` / `SmallVec<T, N>`（`isMoveOnly`/`needsDrop` 分離・`OwnedStruct` `rt` 緩和・`managed` `Slice` 親一般化・Wasm 1 MiB スタック保護） |
| **Stage 4（`prove` / `mutate` / `--release`）** | 上記約 35 行の IR ベース SMT 公理統合、`--release` 時のデバッグ確保テーブル除外 |
| **Stage 5（`@triad/std` / 実アプリ移植）** | `microdaw`/`retouch`/`gzlog` 移植結果を踏まえ Tier 2（`SoaVec`, `Result` 未使用検査, `BitSet`, `GrowArena`）を再評価 |

---

## 7. 実装着手前に確定すべき未決事項

1. **`Slice.copyFrom` の部分重複時セマンティクス**: 同一バッファ内で範囲が重なるスライス同士のコピー（例: `v.borrowSlice(0, 4).copyFrom(v.borrowSlice(2, 6))`）を、(A) **推奨**: 排他規則へ統一して **`T013` トラップ**（重複コピー用には別 API `copyWithin` を将来検討）とするか、(B) Odin `copy` 同様に **`memmove` で許容**するか。
2. **Wasm `-mbulk-memory` 導入の実機確認**: `wasm-build.ts` の実ツールチェーン（`clang` / `wasm-ld`）でのコンパイル動作および [emit-c-wasm.ts:100,122-137](../packages/compiler/src/emit-c-wasm.ts#L100) の `TRIAD_NO_BUILTIN` `memcpy`/`memmove`/`memset` との相互作用確認。
3. **`FixedArray<T, N>` / `SmallVec<T, N>` のサイズ上限ポリシー**: 型単体上限（例: 64 KiB）に加え、複数の `FixedArray` を含む `OwnedStruct` や `"use rt"` 関数フレーム合計サイズの上限検査をどう設定するか。
4. **`ArenaMark` 巻き戻し忘れに対する静的診断の要否**: エポックスタックによりメモリ安全性は担保されるため、早期 `return` 等での `rewind` 書き忘れに対する `strict-ownership.ts` での警告／エラー化は実運用後に必要性を判断する。
