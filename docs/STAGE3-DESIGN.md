# TriadScript Stage 3 詳細設計

作成日: 2026-11-28  
ステータス: **完了（履歴記録）**  
親ドキュメント: [DESIGN-v0.md](DESIGN-v0.md) / [ODIN-EVALUATION.md](ODIN-EVALUATION.md) / [AGENTS.md](../AGENTS.md)

> [!NOTE]
> 本書は Stage 3 実装時の設計記録です。後続ステージで以下の変更が加わっています: パッケージ名を `@triad/*` から `@kw4r3n/triad-*` へ改称、Stage 5B-1 にて `RtAudioKernel.free` / `RtAudioBox.free` を `dispose()` へ一本化、Stage 5C-1 にて `T | null` を廃止、`wasm.ts` を削除、Linux に加え macOS / Windows および `--target=native` をサポート。最新仕様は [AI-GUIDE.md](AI-GUIDE.md) / [LANGUAGE.md](LANGUAGE.md) を参照してください。

本書は、[DESIGN-v0.md §8](DESIGN-v0.md#8-%E6%AE%B5%E9%9A%8E%E7%9A%84%E3%83%AD%E3%83%BC%E3%83%89%E3%83%9E%E3%83%83%E3%83%97) に定める **Stage 3（C FFI（`*.c.d.ts`）・`Spawn` / `Ring`・RT Audio プリミティブ・Node/Browser ビルド）** および [ODIN-EVALUATION.md](ODIN-EVALUATION.md) の Tier 1 前半について、実装着手に先立ち合意・確定した設計判断、実装スライス、既知の罠と対策をまとめたものです。

---

## 1. 確定した設計判断（12 項目）

1. **全体スコープと Odin Tier 1 の配置**
   - Stage 3 は前提基盤 **Slice 3-0**（Odin Tier 1 前半: `Arena.mark`/`rewind`・`capacity`/`used`、`TriadCtx` バイト／ピーク／リーク箇所追跡・`t.allocStats`/`t.withAllocBudget`、`Vec`/`Slice`/`Pool` API 補完、全ビットゼロ `calloc`/`memset` 最適化 + Wasm `-mbulk-memory`/`__builtin_memset`/`__builtin_memcpy`）と、**コア 5 スライス（3A〜3E）** で構成する。
   - [ODIN-EVALUATION.md §3.3](ODIN-EVALUATION.md#L109-L140) の `FixedArray<T, N>` / `SmallVec<T, N>` は `isOwnedStrictType` の 2 分割と `managed` `Slice` 親種別の一般化を伴う独立作業のため、**Stage 3.5 以降へ分離**する。

2. **`Slice.copyFrom` の部分重複時セマンティクス**
   - `Slice<T>.copyFrom(src: Ref<Slice<T>>): void` は長さ不一致を `T002` とし、C11/UBSan 対策の `len > 0` ガード（空 `ArenaBuf` 由来の `ptr == NULL` に対する `memcpy(NULL, NULL, 0)` UB 回避）を置いた上で、同一バッファ内の範囲重複は排他規則へ統一して **`T013` トラップ** とする（自己重畳コピーが必要になった場合は将来別 API `copyWithin` を検討する）。

3. **`rt+unsafe` からの C 関数呼び出し記法と `query` 健全性**
   - `rt+unsafe`（`Ffi` 引数を持てない層）からは `@triad/core` の **`cCallRt(c_fn, ...args)`** を経由して C 関数を呼び出す。`*.c.d.ts` は `Ffi` 第 1 引数付きの 1 シグネチャのみを維持するため、無改造の標準 `tsc --noEmit` で赤波線ゼロを保てる。
   - `overlay.ts` では「`rt+unsafe` 内の `cCallRt(c_fn, ...)` 第 1 引数位置」に限り `hasCapabilityMarker` による `E4006` 検査を免除する。
   - `query.ts` は `capabilities.length === 0` のみの決定性判定を改め、`"use unsafe"` 関数および `Ring*`/`CHandle` を引数・シグネチャに含む関数を `unsafe: true` / `deterministic: false` として報告する。

4. **`Ffi` 権限境界とテスト経路**
   - 一般コードからの `Ffi` 生成は禁止し、ホスト境界（`createHostCaps()` 等）からのみ注入する。
   - `triad test --backend=c` での C FFI 単体テスト用に、`test(...)` 内限定で取得可能な **`t.ffi()`** を用意する（`--backend=wasm` または `--backend=both` 指定時は `E4009`）。

5. **`Ptr.box<T>` の対象型**
   - 純ネイティブ確保を採用する TriadScript v0 の方針に合わせ、**全 `Native` 値型**（`Copy`・`Vec`・`Pool`・`Arena`・`Ring*`・`CHandle`・`OwnedStruct`）を `Ptr.box<T>` で格納可能とする。借用型（`Ref`/`Mut`/`Slice`）と `Resource` のみ除外する（`E4007`/`E3004`）。

6. **`*.c.d.ts` 配置・マージ・`headercheck`・仮想プロジェクト**
   - `declare module "c:<pkg>:<header>"` はアンビエント `*.c.d.ts` ファイルのみ許可し、トップレベル `import`/`export`、通常 `.ts` ファイル内の `declare module "c:..."`、および `"c:..."` の再エクスポートは `E7002` で禁止する。
   - 複数 `*.c.d.ts` 間での同一 `"c:<pkg>:<header>"` のマージを許容し、同一 spec 内での同名シンボル重複のみ `E7002` で禁止する。
   - `headercheck`（`pkg-config` + `cc -std=gnu11 -fsyntax-only` による `_Static_assert` 検証、環境変数込みキャッシュキー・`sanitizeCflags`・`cc` stderr 添付）は spec 単位で合算実行し、診断（`E2009`/`E4007`/`E7002`）の `file`/`range` は各シンボル定義元の `*.c.d.ts` へ正確にアンカーする。`Ptr.sizeOf<T>()` は呼び出し側ファイルが `import` している `"c:..."` ヘッダ集合から解決する。
   - `TsProjectHost` に `getAmbientCDeclFiles()` を追加し、仮想プロジェクト（`virtualByDir`）はローカル import グラフ配下の全ディレクトリから `*.c.d.ts` を自動包含して `invalidateFiles` にも追従させる。

7. **`Resource`・`cfn`・`CHandle`・`usize` 境界・`TriadTrapBus`**
   - `using r = Resource.own/ownWith` を `strict`/`rt` で許可し（`strict-body.ts` の一律 `E4002` 制限を緩和）、IR で `{ active: bool, val, ctx, cleanupFn }` スロットへ展開して通常終了・`break`/`continue`/`return`・`__triad_cleanup` の全経路で静的 LIFO 解放する。**`__triad_cleanup` 実行時は `ctx->trap_*` をローカル退避・クリアして cleanup 関数を完走させ、完了後に元の第 1 トラップを復元する**（巻き戻し中の cleanup 側トラップは破棄、通常終了時は伝搬し、外側 `using` も完走させる）。
   - `cfn(f)` トランポリンはスタック上の `TriadCtx local_ctx` で実行し、動的確保（`calloc`/`free`）および `setjmp` を一切使わない。`local_ctx.trap_code != 0` 時は `TriadTrapBus` へ first-trap-wins で発行しゼロ値を返す。
   - `CHandle<T>` は `managed` 境界において 128-bit `TRIAD_HANDLE_TAG` 付き不透明 `TriadHandle`（`TRIAD_HK_CHANDLE`、auto-`free` なし・ムーブ後 `T008`）とし、生アドレス受け渡しによるポインタ偽造を防止する。
   - `usize` ↔ `size_t` 全境界（C 関数戻り値、`cfn` 引数、`CStruct` `usize` フィールド読出、非定数 `c:` `usize` 定数読出）で `> UINT32_MAX -> T003` を検査する。
   - `TriadTrapBus` は `TriadNapiCtx` から独立した原子参照カウント構造体（固定長 `char file[512]` / `char msg[256]`、first-trap-wins）とし、メインと `Spawn` Worker は同一バス（`trapBusPtr` + `refcount++`）を共有、外部 C スレッドは `_Thread_local` → `_Atomic last_bus` フォールバックで参照する。併せて `TriadCtx` に `call_depth`（＋ C 側スタック下限ガード）を導入し `T006` を保証する。
   - メインスレッドへの外部トラップ浮上点は (a) `strict`/`rt` 境界関数復帰時、(b) `emit-managed.ts`（外部トラップフック有効時）が `await` / `for await` / `await using` へ挿入するチェックおよび `Port.recv()` 再開時、(c) テスト・実行終了時の `stopIsolates()` 完了後とする。

8. **C / Wasm の `Ring<T>` バッキングと非 COI フォールバック**
   - `Ring.create<T>(alloc, cap): RingPair<T>`（`RingPair<T> = OwnedStruct<{ readonly tx: RingTx<T>; readonly rx: RingRx<T> }>`）。容量 `cap` は `2^k`（`1 <= cap <= 2^31`）以外は `T014`。`RingRx<T>.pop(): T | undefined`（`RingRx<T | undefined>` / `RingRx<T | null>` への `.pop()` は `E4002`）。要素 `T` は `Native & Copy & Send`（`ArenaBuf`/`Ptr*`/`CHandle` 除外）。
   - **C バックエンド**: **純 C11 64B パディング原子参照カウント `TriadRing` ＋ `Port` 未受信トークン回収**（V8/N-API 非依存・ASan/UBSan・外部 C RT スレッドすべてで単一実装）。
   - **Wasm バックエンド**: スレッド間でリニアメモリ非共有のため、最初から**ホスト側 `SharedArrayBuffer`（非 COI 時は `ArrayBuffer` + `MessagePort`）テーブル ＋ 4 本の `env` import（`triad_ring_create` / `triad_ring_push` / `triad_ring_pop` / `triad_ring_drop`）**に統一する。
   - **非 COI `MessagePort` フォールバック**: **軽量クレジット制**（送信側 `inFlight >= cap` で `push() = false` を返し、受信側が消費バッチごとに `ack` を返却して無制限キュー膨張を防ぐ）。

9. **`managed` 所有値エルゴノミクス・`Spawn` / `Port<S, R>`**
   - **全所有フィールドを同時消費するフラット分割代入（`const { tx, rx } = ...`、所有フィールドを 1 つでも取り残す場合は `E3003`）** を `strict` / `managed` 両層で解禁する。
   - `Ring.create` を含むネイティブコンテナの直接生成は Stage 2 と統一し `strict` 経由とし、`OwnedCell<T>` は Stage 5 送りとする。
   - `Spawn.isolate` は `E2010`/`E2011` 検査済みのトップレベル `managed` 関数に対し、`emit-managed.ts` が内部エイリアス `export { fn as __triad_iso_N }` を自動付与して静的レジストリ経由で起動する完全静的 ESM とする（`new Function` 不使用）。
   - `Port<S, R>.recv(): Promise<R | undefined>`（`R` に `undefined` を含む型は `E2010` 禁止、`close()` による残余ドレイン後に `undefined` 返却）。所有コンテナ（`Vec`/`Pool`/`Arena`/`OwnedStruct`）の `Port` 転送は送信側ハンドルをムーブ無効化しつつ Transferable `ArrayBuffer` へパックし、受信側 `TriadCtx` / Wasm インスタンス上で再構築する。
   - テスト用にインプロセス `FakeSpawn`（デッドロック `T006` 検知付き）を用意し、`test-runner.ts` は各テスト後に `stopIsolates()` の完了を待機する。また `wasm-runtime.ts` にブラウザメインスレッド 4 KiB 制限回避用の非同期 `createWasmAddonAsync` / `instantiateWasmModuleAsync` を追加する。

10. **RT Audio コールバックプリミティブ**
    - [AGENTS.md §2](../AGENTS.md#L18) に従い、コンパイラ内蔵は Audio 固定シグネチャの最小プリミティブ **`rtAudioKernel<S>(render)`** のみとする（`E2013`: `render` はトップレベル非ジェネリック安全 `"use rt"` 関数 `(state: Mut<S> | S, out: Mut<Slice<f32>>, frames: usize) => void`、`S` は `Native & Send` で `Ptr*`/`CType`/`CStruct`/`CHandle`/`ArenaBuf`/`Result<Owned, E>` 禁止）。
    - C/NAPI 生成: 状態ムーブ `init(state) -> TriadRtBox*`、外部 C RT スレッド直呼び用の C ABI 関数 `renderC(box, float* out, uint32_t samples, uint32_t frames)`（`TriadTrapBus` 連動＋トラップ時無音化）、JS/テスト用 `render(box, Float32Array, frames)`、解放 `free(box)`。
    - Wasm 生成: `triad_rt_init_<id>` / `triad_rt_render_<id>` / `triad_rt_free_<id>` ＋ `WasmModuleSchema` 登録 ＋ `triad-worklet.js`（`AudioWorkletProcessor`）。
    - `Audio` / `SDL3` / `Web Audio` / `FakeAudio` 自体は Stage 5 `@triad/audio` へ分離する。

11. **`triad build` の出力モード**
    - `triad build --target=node|browser [--backend=c|wasm] [-o <dir>]` の **`--mode=lib` のみ** を Stage 3 スコープとする（`app.js` の `await load(opts?) -> { exports, createHostCaps, stop }` ＋ `triad-worker.js` ＋ `triad-worklet.js` ＋ `.node`/`.wasm` 出力、C-only 機能の Browser/Wasm 指定は `E4009`）。
    - `--mode=app` と `triad run` は `@triad/std` 整備と合わせて Stage 5 へ回す。

12. **`--target=node` での外部 `npm` パッケージ扱い**
    - `--target=node`（`--mode=lib`）では、`@triad/core` とプロジェクト内ローカル `.ts` のみ `esbuild` でバンドルし、外部 `npm` パッケージは `external` として Node 標準解決へ委譲する（ネイティブ npm アドオンや CJS/ESM デュアルパッケージとの互換性を維持）。
    - `--target=browser` では外部パッケージも含めてバンドルし、出力への `node:*` およびホスト絶対パスの非混入を検査する。

---

## 2. 段階的実装フェーズ（6 スライス: 3-0 → 3A → 3B → 3C → 3D → 3E）

| スライス | スコープ | 主な変更・新規ファイル | 完了条件・検証 |
| --- | --- | --- | --- |
| **Slice 3-0** | Odin Tier 1 前半（メモリ計測・`Arena.mark`・既存コンテナ補完） | `packages/core/src/index.ts`, `emit-c-types.ts`, `emit-c-core.ts`, `emit-c-napi.ts`, `emit-c-wasm.ts`, `wasm-build.ts`, `wasm-runtime.ts`, `managed-ownership.ts`, `emit-managed.ts`, `test-runner.ts` (`Arena.mark`/`rewind`・先頭 144B 64-bit エポックスタック・`uint32_t gen` ラップ修正、`capacity`/`used`、`TriadCtx` バイト/ピーク/リーク箇所、`t.allocStats`/`t.withAllocBudget`、`Vec.capacity`/`tryPush`/`reserve`/`swapRemove`・`Slice.copyFrom` (`T013`)・`Vec.extendFromSlice`・`Pool.clear`/`firstHandle`/`nextHandle`、全ビットゼロ `calloc`/`memset` + Wasm `-mbulk-memory`/`__builtin_memset`/`__builtin_memcpy`) | `--backend=both` 差動テスト + ASan/UBSan + OOM `T006` 巻き戻し + Wasm `memory.fill`/`memory.copy` 生成確認 |
| **Slice 3A** | C FFI フロントエンド・`*.c.d.ts`・`headercheck` | `packages/core/src/index.ts` (`Ptr`/`ConstPtr`/`CType`/`CStruct`/`CHandle`/`Resource`/`cfn`/`cCallRt`・`t.ffi()`), `ts-host.ts` (`getAmbientCDeclFiles` + 複数 dir 仮想プロジェクト), `ast-utils.ts`, `overlay.ts` (`"use unsafe"` `E1009`/`E4008`、`.ts` 内 `declare module` `E7002`、`cCallRt` の `E4006` 局所免除), *(新規)* `cdecl.ts` / `headercheck.ts` (spec 単位マージ `headercheck` + `*.c.d.ts` への正確な診断アンカー), `strict-*` (`using Resource` 許可・`Ptr.box` 全 `Native` 許可含む), `query.ts` (`unsafe` / `deterministic: false`), `explain.ts` | 無改造 `tsc --noEmit` 赤波線ゼロ＋仮 `.pc`/`.h` フィクスチャで `E2009`/`E4007`/`E4008`/`E7002`・複数 `*.c.d.ts` マージ・`PKG_CONFIG_PATH` キャッシュ追従・`query` 決定性テスト |
| **Slice 3B** | C FFI コード生成・`Resource`・`cfn`・`TriadTrapBus` | `ir.ts`, `ir-lower.ts`, `emit-c-core.ts` (トラップ退避/復元付き `Resource` 静的 LIFO 解放＋`call_depth`/スタック `T006` ガード＋`usize` 境界 `T003`), `emit-c-napi.ts` (独立参照カウント `TriadTrapBus`・タグ付き `TRIAD_HK_CHANDLE`・ゼロ確保スタック `TriadCtx` `cfn` トランポリン), `native.ts` (`pkg-config --cflags/--libs` とハッシュ統合), `emit-managed.ts` (`c:` import 除去 + `await`/`for await`/`await using` フック), `test-runner.ts` (`t.ffi()`・`E4009`) | 実共有ライブラリ C フィクスチャで FFI・`CStruct`・`Resource` トラップ時 LIFO 完走（cleanup 内トラップ含む）・外部 `pthread` `cfn` トラップ＋ASan/UBSan 検証 |
| **Slice 3C** | `Ring<T>`・`Send`・`Spawn` / `Port<S, R>` | `packages/core/src/index.ts` (`Ring`/`RingTx`/`RingRx`/`RingPair`/`Port`/`Spawn`/`FakeSpawn`), `strict-*` & `managed-ownership.ts` (`Send` `E2010`/`E2011`、全所有フィールド分割代入), `ir.ts`/`ir-lower.ts`, C 純 C11 `TriadRing` + Port 未受信トークン回収、Wasm ホストテーブル（SAB + 非 COI 軽量クレジット制 `MessagePort`）& 所有コンテナ `ArrayBuffer` 転送, `emit-managed.ts` (`__triad_iso_N` 自動 export + `Port.recv` トラップ接続), `wasm-runtime.ts` (`createWasmAddonAsync` / `instantiateWasmModuleAsync`), Node `worker_threads` ホスト & `test-runner.ts` (`stopIsolates()` 待機統合) | `--backend=both` 差動テスト、2-Worker SPSC ストレス、所有コンテナ転送＆リークゼロ検証、Isolate トラップ伝搬、`FakeSpawn` デッドロック `T006` |
| **Slice 3D** | RT Audio コールバックプリミティブ | `packages/core/src/index.ts` (`rtAudioKernel`/`RtAudioKernel`), `strict-*` (`E2013`), `emit-c-napi.ts` / `emit-c-wasm.ts` / `wasm-runtime.ts` (`init`/`renderC`/`render`/`free`・トラップ時無音化＋`TriadTrapBus`・`triad_rt_*` export) | C スレッド模擬 RT レンダリング＆トラップ無音化、Wasm 差動テスト |
| **Slice 3E** | `triad build`（Node-API / Browser + AudioWorklet） | *(新規)* `build-node.ts` / `build-browser.ts` (`esbuild` `--mode=lib` 純 ESM バンドル、`--target=node` 外部 `npm` `external`、静的 `triad-worker.js` + `triad-worklet.js` SAB/MessagePort クレジットフォールバック), `cli.ts` (`build`), `E4009` | 出力バンドルの `node:*` / ホスト絶対パス非混入検査、Node 実行確認、ローカル Playwright `chromium_headless_shell` での Browser Worker + AudioWorklet（COI / 非 COI 両モード）E2E 検証 |

---

## 3. 実装時の重要不変条件・既知の罠と対策

Stage 2 実コードと `szigyr` v1 を照合して特定した既知の罠を、着手前から不変条件として固定します。

1. **`Resource` のトラップ巻き戻し衝突**: `emit-c-core.ts` の `__triad_cleanup` は `ctx->trap_code != 0` の状態で実行される。cleanup 関数内の演算・呼出が即中断されないよう、cleanup 実行前後で `ctx->trap_*` を退避・クリア・復元する。
2. **`rt+unsafe` の `E4006` 誤爆と `query.ts` 決定性誤判定**: `cCallRt(foo_add, ...)` の関数型引数にある `Ffi` を再帰走査が拾わないよう `overlay.ts` で第 1 引数のみ免除する。併せて `query.ts` で `"use unsafe"` と `Ring*`/`CHandle` を `deterministic: false` / `unsafe: true` にする。
3. **`TriadTrapBus` 寿命と C 再帰スタック保護**: `TriadTrapBus` を `TriadNapiCtx` に埋め込むと Worker / 外部 C スレッド解放時に UAF するため独立した原子参照カウント構造体とし、未実装だった `TriadCtx.call_depth` + C スタック下限ガード（`T006`）も併設する。
4. **`*.c.d.ts` アンカリングと複数ディレクトリ仮想プロジェクト**: `overlay.ts` の `file: absFile` 固定を改め、`headercheck` / `E7002` 診断を `*.c.d.ts` 側ノードへ正確にアンカーする。`ts-host.ts` の仮想プロジェクトは import グラフ配下の全ディレクトリから `*.c.d.ts` を拾う。
5. **Browser メインスレッドの 4 KiB 同期 Wasm 制限**: `wasm-runtime.ts` の同期 `new WebAssembly.Module` / `Instance` はブラウザメインスレッドで 4 KiB 超で `RangeError` を投げるため、`createWasmAddonAsync` / `instantiateWasmModuleAsync` を用意する。
6. **Wasm `Ring` のホストテーブル統一**: `Ring.create` 時点では `tx`/`rx` が他スレッド（Worker / AudioWorklet）へ渡るか不明かつ Wasm リニアメモリはスレッド間非共有のため、最初からホスト側 SAB / `MessagePort` テーブル + 4 `env` import に統一する。
7. **Wasm `-mbulk-memory` と `-ffreestanding`**: `wasm-build.ts` の `-ffreestanding` は暗黙に `-fno-builtin` を有効にするため、`-mbulk-memory` を追加しても通常の `memset`/`memcpy` 呼出からは `memory.fill`/`memory.copy` が生成されない（`clang 23.1.5` 実測確認済）。`#ifdef TRIAD_FREESTANDING` 下で `__builtin_memset` / `__builtin_memcpy` / `__builtin_memmove` を使用する。

---

## 4. Stage 3 で意図的に先送りするもの

- `FixedArray<T, N>` / `SmallVec<T, N>` → **Stage 3.5 以降**
- `OwnedCell<T>`、`managed` からの直接コンテナ生成（`Vec.create`/`Pool.create`/`Arena.create`/`OwnedStruct.create`/`Ring.create`） → **Stage 5**
- `triad build --mode=app`、`triad run`、`@triad/std`（`Fs`/`Net`/`Proc`/`Clock`/`Random`/`Log`/`Json` 分離）・`@triad/display`・`@triad/audio` → **Stage 5**
- `forAll` / 単一 C ビルド `mutate` / IR ベース SMT `prove` / 薄い `mcp` → **Stage 4**

---

## 5. 実装着手時に確認する軽量スパイク（既知の未検証事項）

- **Slice 3E 着手前の Playwright `chromium_headless_shell` AudioWorklet スパイク**: 導入済みの `chromium_headless_shell` で `--autoplay-policy=no-user-gesture-required` 等を用い、`OfflineAudioContext` またはモック出力で `AudioWorkletNode.process()` がヘッドレス実行できるかを最小コードで先行確認する。
