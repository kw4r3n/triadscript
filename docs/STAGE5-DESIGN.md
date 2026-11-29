# TriadScript Stage 5 詳細設計

作成日: 2026-11-30  
ステータス: **確定（2026-11-30 グリル完了）**  
親ドキュメント: [DESIGN-v0.md](DESIGN-v0.md) / [STAGE3-DESIGN.md](STAGE3-DESIGN.md) / [STAGE4-DESIGN.md](STAGE4-DESIGN.md) / [REFACTOR-PLAN.md](REFACTOR-PLAN.md) / [ODIN-EVALUATION.md](ODIN-EVALUATION.md) / [AGENTS.md](../AGENTS.md)

本書は、[DESIGN-v0.md §8](DESIGN-v0.md#8-%E6%AE%B5%E9%9A%8E%E7%9A%84%E3%83%AD%E3%83%BC%E3%83%89%E3%83%9E%E3%83%83%E3%83%97) に定める **Stage 5（`@triad/std`・アプリ実行基盤・拡張パッケージ・実アプリ構築）** について、Stage 4.5 剪定完了時点の実コード検査・設計グリル（D1–D8）・前身 `szigyr` v1 遺産の棚卸しを経て確定した設計判断、Stage 5A の実装仕様、既知の罠と対策をまとめたものです。

---

## 1. 確定した設計判断（上位前提＋グリル確定 D1–D8）

### 1.1 上位不変条件（[AGENTS.md](../AGENTS.md) / [DESIGN-v0.md](DESIGN-v0.md) 由来）

1. **無改造の標準 `tsc --noEmit` / VS Code で赤波線ゼロ**: 全ファイル `.ts` 統一と `"types": []`（`E7003`）を維持し、`@triad/std` および `@triad/std/node` も純 TS 型・`*.d.ts` 経由で標準 `tsc` 互換とする。
2. **コンパイラ本体へドメイン I/O 権限をハードコードしない**: コンパイラ内蔵は汎用 `Capability` マーカーと基盤権限 4 種（`Alloc` / `Ffi` / `Js` / `Spawn`）＋ RT コールバック基盤のみに限定し、`Fs` / `Proc` / `Clock` / `Random` / `Log` 等はすべて `@triad/std` へ分離する。
3. **`strict` / `rt` の JS エミュレーションを復活させない**: C（Node-API / Linux）と Wasm の 2 系統のみを維持し、`managed` 境界のデータ転送（`u8` 一括転送）も既存ネイティブハンドル上に薄く載せる。
4. **非サンドボックス原則と Stage 4.5 剪定の成果を保つ**: 敵対的 JS 脱出追跡を積み増さず、Stage 4.5 で確立したモジュール境界（循環依存ゼロ、`emit-managed.ts` / `build-cache.ts` の依存禁止）を厳守する。
5. **前身 `szigyr` に寄せず、標準 TS と TriadScript 3 層構造に最も自然な設計を採る**: `System` 神オブジェクトや `null` 多用、動的 JS ブリッジ等の `szigyr` 都合の規約は持ち込まず、`undefined` / `Uint8Array` / `Result<void, IoError>` / `Disposable`・`AsyncDisposable` といった標準 TS イディオムで設計する。

### 1.2 グリル確定判断（D1–D8）

1. **D1（段階スライス 5A → 5B → 5C）**: Stage 5 を 3 段階に分割し、まず **Stage 5A** から設計・実装する。
   - **5A**: `@triad/std` 最小コア（`Fs`/`Proc`/`Clock`/`Random`/`Log`/`Json` + `Fake*`）・`Js` 例外境界・`u8` 一括バイト転送・Node `--mode=app` / `triad run`・実証 CLI `examples/gzlog`。
   - **5B**: `@triad/std` への `Net`/`Url`/`detmath` 追加・`@triad/std/browser`・拡張パッケージ `@triad/audio` / `@triad/display`・Browser `--mode=app`・GUI/Audio 実アプリ。
   - **5C**: 回帰ベンチ（`t1`–`t5`, `m` 相当）による C/Wasm/`--release` 性能実測と、先送り言語機能の再評価。
2. **D2（エントリ規約・ルート権限注入）**: コンパイラはルート権限 **`HostCaps`**（`alloc`, `spawn`, `ffi?`, `js`, `args`）のみを `export function main(host: HostCaps): void | number | Promise<void | number>`（引数省略可）へ渡し、戻り値 `number` をプロセス終了コードにする（`Proc.setExitCode` は作らない）。ドメイン権限は `@triad/std/node` 等のファクトリが `Js` 権限（または `HostCaps`）を受け取って派生する。
3. **D3（5A `@triad/std` 範囲・API 規約）**: TS 標準イディオムを徹底（欠損は `undefined`、空成功は `Result<void, IoError>`、バイナリは `Uint8Array`、外部資源は `Disposable` / `AsyncDisposable`）。5A は **`Fs` / `Proc` / `Clock` / `Random` / `Log` / `Json`（`@triad/core` から移設）＋各 `Fake*`**（`FakeFs`, `FakeProc`, `FakeClock`, `SeededRandom`, `MemoryLog`）に絞り、`Net` / `Url` / `detmath` は 5B 以降へ先送りする。
4. **D4（`Js` 権限の役割）**: `Js` に最小の例外捕捉境界 **`try<T>(fn: () => T): Result<T, JsError>`** と **`tryAsync<T>(fn: () => Promise<T>): Promise<Result<T, JsError>>`** のみを持たせる（`Trap` は捕捉せず再送出し、`isSyncExemptCallback` 対象外として所有ハンドル捕捉 `E3007` を維持）。動的 JS ブリッジ（`call`/`get`/`set`/`decode` 等）は入れない。併せて 4 基盤権限の対称性のため `Test.js(): Js` を追加する。
5. **D5（実行・ビルド基盤の 5A スコープ）**: 5A で **Node `--mode=app`** と **`triad run`**（`--json` 対応）を実装する。Browser `--mode=app` は 5B、MCP `triad_run` は見送りとする。
6. **D6（境界転送・先送り言語機能）**: `managed` 境界の `Slice<u8>` / `Vec<u8>` に薄い一括バイト転送（`toBytes(): Uint8Array`、`copyFromBytes(src: Uint8Array): void`、および `Vec<u8>` の `extendFromBytes(src: Uint8Array): void`）のみ 5A で追加する。`FixedArray<T, N>` / `SmallVec<T, N>`・`OwnedCell<T>`・`managed` 直接コンテナ生成・`Result` 未使用診断はすべて 5B/5C へ保留する。
7. **D7（`@triad/std` サブパス構成・解決・バンドル）**: `packages/std` を **`@triad/std`**（環境非依存の型・`Json`・`Fake*`）と **`@triad/std/node`**（Node 実装 `createNodeStd`）にサブパス分離する（5B で `@triad/std/browser` を追加）。コンパイラはドメイン権限の意味論を一切持たず、[pkg-resolve.ts](../packages/compiler/src/pkg-resolve.ts) / [ts-host.ts](../packages/compiler/src/ts-host.ts) / [build-node.ts](../packages/compiler/src/build-node.ts) でパッケージ解決と `--mode=app` バンドルのみ `@triad/core` 同様に薄く対応する。
8. **D8（5A 実証ターゲット）**: TriadScript 流で新規構築する圧縮ログ解析 CLI **`examples/gzlog`** 1 本で、無改造 `tsc --noEmit`・`triad check`・`triad test`（`Fake*`）・`triad prove --strict`・`triad build --target=node --mode=app --release`・`triad run` を一気通貫検証する。

---

## 2. Stage 5A 詳細アーキテクチャ設計

### 2.1 `@triad/core` の最小変更と `u8` 一括バイト転送

- **[packages/core/src/index.ts](../packages/core/src/index.ts)**:
  - `JsError`（`{ readonly name: string; readonly message: string; readonly cause?: unknown }`）と `Js` メソッド（[L93-L95](../packages/core/src/index.ts#L93-L95)）を追加する：
    ```ts
    export interface JsError {
      readonly name: string;
      readonly message: string;
      readonly cause?: unknown;
    }

    export interface Js extends Capability {
      readonly __triadJs: true;
      try<T>(fn: () => T): Result<T, JsError>;
      tryAsync<T>(fn: () => Promise<T>): Promise<Result<T, JsError>>;
    }
    ```
  - `HostCaps` 型を公開する：
    ```ts
    export interface HostCaps {
      readonly alloc: Alloc;
      readonly spawn: Spawn;
      readonly js: Js;
      readonly ffi?: Ffi;
      readonly args: readonly string[];
    }
    ```
  - 現在 [L391-L408](../packages/core/src/index.ts#L391-L408) に仮置きされている `JsonError` / `Json` を削除し、`@triad/std` へ移設する。
  - `Slice<T>`（[L134-L141](../packages/core/src/index.ts#L134-L141)）に `toBytes(this: Slice<u8>): Uint8Array;` と `copyFromBytes(this: Slice<u8>, src: Uint8Array): void;` を、`Vec<T>`（[L143-L153](../packages/core/src/index.ts#L143-L153)）に `extendFromBytes(this: Vec<u8>, src: Uint8Array): void;` を追加する（いずれも `managed` 境界専用；`this: Slice<u8>` により他要素型の `Slice<f32>` 等では `tsc` レベルで呼び出し不可）。
- **[packages/core/src/internal.ts](../packages/core/src/internal.ts)**:
  - `createHostJs(): Js` を実装する。`try` / `tryAsync` は `isTrap(e)` のとき必ず再送出し、通常の JS 例外だけを `Result.err({ name, message, cause: e })` に変換する。
  - `Test`（[L1515-L1534](../packages/core/src/internal.ts#L1515-L1534)）へ `js(): Js` を追加し、`t.alloc()` / `t.ffi()` / `t.spawn()` と合わせて 4 基盤権限すべてをテスト内で取得可能にする。なお `Test.js()` は `t.alloc()` 同様にトラップし得ず `Pos` 引数を取らないため、[emit-managed.ts:91-100](../packages/compiler/src/emit-managed.ts#L91-L100) の `TEST_METHOD_ARITY` への登録は不要とする。
- **コンパイラ側の最小追従**:
  - [ast-utils.ts:102](../packages/compiler/src/ast-utils.ts#L102): `CAP_MINTER_NAMES` に `"createHostJs"` を追加し、[overlay-boundary.ts:566,621,635,783](../packages/compiler/src/overlay-boundary.ts#L566-L783) の `E5003` でユーザコードからの直接生成を禁止する。
  - [type-analysis.ts:115-158](../packages/compiler/src/type-analysis.ts#L115-L158): `CORE_CONTAINER_MUTATORS`（`Slice` に `"copyFromBytes"`、`Vec` に `"copyFromBytes"`, `"extendFromBytes"`）と `REF_MUTATING_METHODS` に `"copyFromBytes"`, `"extendFromBytes"` を追加し、契約純粋性（`E6002`）と `Ref<T>` 書き換え禁止（`E3006`）を自動連携させる。
  - [strict-calls.ts](../packages/compiler/src/strict-calls.ts): `Json` 特別扱い（[L429](../packages/compiler/src/strict-calls.ts#L429), [L1040-L1043](../packages/compiler/src/strict-calls.ts#L1040-L1043), [L1827](../packages/compiler/src/strict-calls.ts#L1827)）を削除し、`toBytes` / `copyFromBytes` / `extendFromBytes` の `strict`/`rt` 内呼び出しを `E4001`（`managed`-only）で拒否する。
  - [emit-c-napi.ts:1040-1151](../packages/compiler/src/emit-c-napi.ts#L1040-L1151) および [wasm-runtime.ts:2070-2187](../packages/compiler/src/wasm-runtime.ts#L2070-L2187): 要素型が `t.elem.k === "num" && t.elem.name === "u8"` のハンドルクラスにのみ `toBytes` / `copyFromBytes` / `extendFromBytes` を生成する。N-API は `napi_get_typedarray_info`（`napi_uint8_array`、非 `Uint8Array` は `T003`）＋ `memcpy` / `napi_create_typedarray`、Wasm はリニアメモリ `Uint8Array.subarray`/`set`/`slice` を用い、長さ不一致 `T002`、空長 `len === 0` でのゼロ長ガード、`extendFromBytes` での再確保 OOM `T006` 保護および `Vec` 容量拡張と整合させる。

### 2.2 `@triad/std` パッケージ設計（`packages/std/`）

```json
{
  "name": "@triad/std",
  "version": "0.0.0",
  "private": true,
  "type": "module",
  "dependencies": {
    "@triad/core": "workspace:*"
  },
  "exports": {
    ".": "./src/index.ts",
    "./node": {
      "types": "./src/node.d.ts",
      "default": "./src/node.ts"
    }
  }
}
```

- **`@triad/std`（`src/index.ts`, `src/types.ts`, `src/json.ts`, `src/fake.ts`）**:
  - すべてのドメイン権限インターフェースは `@triad/core` の `Capability` を継承する純 TS 型とし、コンパイラに専用テーブルを持たずに `E4006`（`"use rt"` 禁止）・`E5002`（トップレベル束縛禁止）・`E6002`（契約内禁止）・`triad query` 監査を自動で効かせる。
  - 共通エラー型:
    - `IoError`: `{ readonly code: string; readonly message: string }`
    - `JsonError`: `{ readonly code: string; readonly message: string }`
  - `Fs extends Capability`:
    - `readText(path: string): Result<string, IoError>`
    - `writeText(path: string, text: string): Result<void, IoError>`
    - `writeTextAtomic(path: string, text: string): Result<void, IoError>`
    - `readBytes(path: string): Result<Uint8Array, IoError>`
    - `writeBytes(path: string, data: Uint8Array): Result<void, IoError>`
    - `writeBytesAtomic(path: string, data: Uint8Array): Result<void, IoError>`
    - `exists(path: string): boolean`
    - `stat(path: string): Result<FileStat, IoError>`（`{ readonly kind: "file" | "dir" | "symlink" | "other"; readonly size: bigint; readonly mtimeMs: number }`）
    - `readDir(path: string): Result<DirEntry[], IoError>`（`{ readonly name: string; readonly kind: FsEntryKind }`）
    - `mkdir(path: string, opts?: { readonly recursive?: boolean }): Result<void, IoError>`
    - `remove(path: string, opts?: { readonly recursive?: boolean }): Result<void, IoError>`
    - `rename(from: string, to: string): Result<void, IoError>`
  - `Proc extends Capability`:
    - `run(program: string, args: readonly string[], opts?: ProcOptions): Promise<Result<ProcOutput, IoError>>`
      - `ProcOptions`: `{ readonly cwd?: string; readonly env?: Readonly<Record<string, string>>; readonly stdin?: string; readonly timeoutMs?: number }`
      - `ProcOutput`: `{ readonly exitCode: number; readonly stdout: string; readonly stderr: string; readonly timedOut: boolean }`
    - `env(name: string): string | undefined`
    - `cwd(): string`
    - `args(): readonly string[]`
    - （`setExitCode` は置かず、終了コードは `main` の戻り値 `number` に一本化する）
  - `Clock extends Capability`: `nowMs(): number`, `sleep(ms: number): Promise<void>`
  - `Random extends Capability`: `nextF64(): number`, `nextU32(): number`, `fillBytes(dst: Uint8Array): void`
  - `Log extends Capability`: `info(msg: string): void`, `warn(msg: string): void`, `error(msg: string): void`
  - `Json`（`@triad/core` から移設＋補完）: `Json.parse(s: string): Result<unknown, JsonError>`, `Json.stringify(value: unknown, space?: number): Result<string, JsonError>`
  - テストダブル（純 TS・メモリ完結）: `FakeFs`, `FakeProc`, `FakeClock`, `SeededRandom`, `MemoryLog`, および一括生成ヘルパ `createFakeStd()`。
- **`@triad/std/node`（`src/node.d.ts` + `src/node.ts`）**:
  - `NodeStdCaps`: `{ readonly fs: Fs; readonly proc: Proc; readonly clock: Clock; readonly random: Random; readonly log: Log }`
  - `createNodeStd(host: { readonly js: Js; readonly args?: readonly string[] }): NodeStdCaps` および個別ファクトリ（`createNodeFs(js)`, `createNodeProc(js, args?)`, `createNodeClock(js)`, `createNodeRandom(js)`, `createNodeLog(js)`）。
  - 実行時に `js` が有効な `Js` 権限（`__triadJs === true` かつ `try`/`tryAsync` 保持）であることを検査し、`node:fs` / `node:child_process` / `node:crypto` / `process` に基づく実装を返す。

### 2.3 Node `--mode=app`・`triad run`・`@triad/std` 解決/バンドル

- **`@triad/std` 解決と `types: []` 互換（[pkg-resolve.ts](../packages/compiler/src/pkg-resolve.ts) / [ts-host.ts](../packages/compiler/src/ts-host.ts)）**:
  - `pkg-resolve.ts` に `@triad/std` / `@triad/std/node` 用の解決ヘルパを追加する（プロジェクト側 `node_modules/@triad/std` 優先、未インストール時はワークスペース同梱 `packages/std` へフォールバック）。
  - [ts-host.ts:664-687](../packages/compiler/src/ts-host.ts#L664-L687)（`makeVirtualConfigJson`）の未インストール時フォールバック `paths` に `"@triad/std": [BUNDLED_STD_ENTRY]` と `"@triad/std/node": [BUNDLED_STD_NODE_TYPES]`（`src/node.d.ts`）を登録し、`"types": []` 下でも `node:fs` 等の `@types/node` 依存が型検査へ漏れないようにする。
- **Node `--mode=app` と `HostCaps` 拡張（[build-common.ts](../packages/compiler/src/build-common.ts) / [build-node.ts](../packages/compiler/src/build-node.ts) / [build-browser.ts](../packages/compiler/src/build-browser.ts)）**:
  - [build-common.ts:37](../packages/compiler/src/build-common.ts#L37) の `BuildMode` を `"lib" | "app"` に拡張する。Browser での `--mode=app` は 5A では明示エラー（5B で実装予定）とする。
  - [build-node.ts:158-164](../packages/compiler/src/build-node.ts#L158-L164) の `createHostCaps(args?)` に `js: createHostJs()` と `args: Object.freeze([...(args ?? [])])` を追加し、[build-browser.ts:520-525](../packages/compiler/src/build-browser.ts#L520-L525) にも `js: createHostJs()`・`args: Object.freeze([])` を揃えて追加する。
  - [build-node.ts:180-191](../packages/compiler/src/build-node.ts#L180-L191) の `nodeExternalPlugin` で `@triad/std` および `@triad/std/node` をバンドル対象に含め、生成物 `dist/app.js` が `node_modules` 非依存で単体実行できるようにする。
  - `--mode=app` ビルド時は、エントリ `.ts` に `export` されたトップレベル関数 `main` があり、パラメータ 0〜1 個（`HostCaps` 互換）かつ戻り値型が `void | number | Promise<void | number>` 互換であることを検証した上で、`app.js`（先頭 `#!/usr/bin/env node`、`load()` エクスポート維持＋直接起動時のみ `load()` → `main(createHostCaps(process.argv.slice(2)))` → `finally { await app.stop(); }` → `number` 戻り値で `process.exitCode` 設定、未捕捉 `Trap` は stderr 出力＋非ゼロ終了）を出力する。
- **`triad run` コマンド（[cli.ts](../packages/compiler/src/cli.ts)）**:
  - `triad build` の `--mode=app` を受理する（[L284-L307](../packages/compiler/src/cli.ts#L284-L307)）。
  - `triad run [--backend=c|wasm] [--release] [--strict] [--no-cache] [--timeout=<ms>] [--json] <file.ts> [-- app-args...]` を追加する。
  - エントリとローカル import グラフ・設定のコンテンツハッシュをキーにしたキャッシュディレクトリ（`.triad-cache/run/<hash>`）へ Node `--mode=app` をビルドし、子プロセス `node <outDir>/app.js ...appArgs` として実行する。通常時は `stdout`/`stderr` を継承して終了コードをそのまま返し、`--json` 指定時は `{ kind: "run", exitCode, stdout, stderr, ...(trap ? { trap } : {}) }` を NDJSON 出力する。

### 2.4 実証用リファレンス CLI `examples/gzlog`

TriadScript の模範構成として `examples/gzlog/` を新規構築する（`tsconfig.json` は `E7003` 準拠＋`"types": []` で無改造 `tsc --noEmit` ゼロエラー）：

| ファイル | 層 | 役割と主な検証対象 |
| --- | --- | --- |
| `zlib.c.d.ts` | C FFI 宣言 | `declare module "c:zlib:zlib.h"` + `declare module "c:zlib:stdlib.h"`（`headercheck` 検証） |
| `zlib.ts` | `"use owned"` + `"use unsafe"` | `gzipCompress` / `gzipDecompress` / `crc32`（`Resource.ownWith` + `CHandle` + 平坦 Drop） |
| `parse.ts` | `"use owned"` / `"use rt"` | 高速ログ行スキャン・レベル別集計カーネル（`requires` / `ensures` / `invariant` 付きで `triad prove --strict` 通過） |
| `core.ts` | `managed` | 最小権限 `{ readonly fs: Fs; readonly alloc: Alloc; readonly log: Log; readonly clock: Clock; readonly codec: GzipCodec }` を受け取る業務ロジック、`toBytes`/`copyFromBytes`、`Json` 出力、`FakeFs`/`FakeClock`/`MemoryLog` による `test(...)` 群 |
| `main.ts` | `managed` | `export function main(host: HostCaps): number` で `createNodeStd(host)` と `host.ffi` を配線して `runGzlog` を起動 |

---

## 3. Stage 5B / 5C の位置づけと意図的な見送り

- **Stage 5B（ネットワーク・メディア拡張・Browser App）**:
  - `@triad/std` へ `Net`（`fetch` + `AsyncDisposable` な `serve` + `FakeNet`）・`Url` を追加し、DSP 用数学ライブラリ `@triad/std/detmath`（旧 `szigyr/packages/std/detmath.szigyr` を標準 TS 互換調整して移植）とブラウザ実装 `@triad/std/browser` を整備する。
  - ドメイン拡張パッケージ `@triad/audio` / `@triad/display` を独立パッケージとして構築し、Browser `--mode=app` と GUI/Audio 実アプリ移植を検証する。
  - 併せて `@triad/audio` 整備と同時に、所有ハンドルの解放 API（`RtAudioBox.free()` / `RtAudioKernel.free()` の `Disposable` 統一と `Resource.dispose()` 整合）をクリーンアップする（§5.1 #5）。
- **Stage 5C（回帰ベンチ・先送り言語機能の再評価・Szigyr 言語遺産整理）**:
  - 回帰ベンチ（`t1`–`t5`, `m` 相当）で C / Wasm / `--release` 証明除去の実性能ベースラインを計測する。
  - [STAGE3-DESIGN.md §4](STAGE3-DESIGN.md#L101-L106) および [ODIN-EVALUATION.md §3.3, §4](ODIN-EVALUATION.md#L109-L176) で先送り中の言語機能（`FixedArray<T, N>` / `SmallVec<T, N>`・`OwnedCell<T>`・`managed` 直接コンテナ生成・`Result` 未使用診断・`SoaVec`・`BitSet`・`GrowArena`）を、5A/5B の実需データに基づいて採否判断する。
  - 言語仕様の `szigyr` 遺産整理として、`strict`/`rt` `Option` の `T | undefined` 一本化（`T | null` 廃止）および `taggedUnion` の任意判別子プロパティ対応を実施する（§5.1 #6–7）。
- **意図的な見送り**:
  - MCP `triad_run` ツール（実 I/O 実行面の拡大回避、テストは `triad_test` で代替）。
  - `Proc.setExitCode`（グローバル変異状態を廃し `main` の戻り値 `number` に統一）。
  - コンパイラによる `System` 神オブジェクト自動注入。
  - 動的 JS ブリッジ（`js.call` / `js.get` / `js.set` / `js.decode` 等）。

---

## 4. 実装時の重要不変条件・既知の罠と対策

1. **`"types": []` 下の無改造 `tsc --noEmit` での `@triad/std/node` 型解決**:
   - `packages/std/src/node.ts` 自体は `node:fs` / `node:child_process` を import するため、ユーザ側 `"types": []` 環境で直接 `.d.ts` 代わりに読まれると TS エラーになり得る。`package.json` の `"exports"."./node"."types"` を純 TS 型宣言ファイル `./src/node.d.ts`（`@triad/core` と `@triad/std` のみ参照）へ分離し、[ts-host.ts:664-687](../packages/compiler/src/ts-host.ts#L664-L687) のフォールバック `paths` も `./src/node.d.ts` を指すことで `tsc`・`tsgo` 双方の赤波線を完全に防ぐ。
2. **`u8 = number` 透過エイリアスと一括バイト転送の境界安全**:
   - `Slice<u8>` の `toBytes()` / `copyFromBytes()`、`Vec<u8>` の `extendFromBytes()` は `@triad/core` 上 `this: Slice<u8>` / `this: Vec<u8>` で制約し、コンパイラの `strict`/`rt` 内呼び出しは [strict-calls.ts](../packages/compiler/src/strict-calls.ts) で `E4001` 拒否する。
   - N-API（[emit-c-napi.ts:1040-1151](../packages/compiler/src/emit-c-napi.ts#L1040-L1151)）と Wasm（[wasm-runtime.ts:2070-2187](../packages/compiler/src/wasm-runtime.ts#L2070-L2187)）は `u8` クラス限定でメソッドを生成し、引数非 `Uint8Array` の `T003`・長さ不一致の `T002`・空スライスでの `memcpy(NULL, ..., 0)` 回避（`len > 0` ガード）・Wasm メモリ再割当 OOM `T006` 保護を必ず揃える。
3. **`Js.try` / `Js.tryAsync` の `Trap` 非捕捉と所有権境界**:
   - `Js.try` / `Js.tryAsync` は `isTrap(e)` を決して `Result.err` に変換せず即再送出し、契約違反（`T004`/`T005`/`T010`）・所有権違反（`T008`/`T013`）・OOM（`T006`）の握り潰しを防ぐ。
   - [managed-ownership.ts:185-210](../packages/compiler/src/managed-ownership.ts#L185-L210) の `isSyncExemptCallback` には追加しない（外側の所有ハンドル捕捉を `E3007` で防ぐ）。また `createHostJs` は [ast-utils.ts:102](../packages/compiler/src/ast-utils.ts#L102) の `CAP_MINTER_NAMES` へ登録し、[overlay-boundary.ts:566,621,635,783](../packages/compiler/src/overlay-boundary.ts#L566-L783) の `E5003` 検査を効かせる。
4. **`Json` の `@triad/core` → `@triad/std` 移設に伴う既存参照更新**:
   - [strict-calls.ts:429,1040-1043,1827](../packages/compiler/src/strict-calls.ts#L1040-L1043) の `Json` 特別扱いを整理し、[explain.ts:53,336](../packages/compiler/src/explain.ts#L53) のメッセージ表現と、既存テスト（[overlay.test.ts:1019,1028](../packages/compiler/test/overlay.test.ts#L1019-L1028), [variance-and-query.test.ts:870](../packages/compiler/test/variance-and-query.test.ts#L870), [fixtures/sample/good.ts:4,47](../packages/compiler/test/fixtures/sample/good.ts#L4-L47)）の import 先を `@triad/std` へ更新する。
5. **Node `--mode=app` / `triad run` の実行ライフサイクルとキャッシュキー**:
   - 生成 `app.js` の直接起動判定は `realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))` とし、symlink 経由の実行やライブラリとしての `import { load }` 両方に対応する。
   - 実行経路は `try { ... } finally { await app.stop(); }` で必ず `Spawn` Worker とネイティブコンテキストを終了する。
   - `triad run` のキャッシュキーにはエントリおよびローカル import グラフ・`tsconfig.json`・`*.c.d.ts`・`backend`・`release`・`strict`・`--` 以前のビルド設定をすべて含め、`--` 以降のアプリ引数のみを実行時 `process.argv` へ渡す。
6. **モジュール境界不変条件の維持**:
   - `packages/compiler/src/*.ts` 間の循環依存ゼロ、[emit-managed.ts](../packages/compiler/src/emit-managed.ts) および [build-cache.ts](../packages/compiler/src/build-cache.ts) の禁止 import 制約（[REFACTOR-PLAN.md §3.2](REFACTOR-PLAN.md#L91-L96)）を破らない。

---

## 5. 前身 Szigyr（v1）寄せすぎ・遺産の棚卸し

現時点のコードベース全体を調査し、前身 `szigyr` v1 の影響が残っている箇所について、すべて「どの段階でどう解消するか」の段階的クリーンアップ計画と「TriadScript でも正当に維持すべき設計」に整理する。

### 5.1 解消計画（Szigyr 遺産の段階的クリーンアップ）

| # | 対象と現行箇所 | 現行の課題 | 解消時期・到達設計 |
| --- | --- | --- | --- |
| 1 | `@triad/core` の `Json` 仮置き（[packages/core/src/index.ts:391-408](../packages/core/src/index.ts#L391-L408)） | `// shortcut:` の通り `@triad/std` 未整備期の仮置き | **Stage 5A**: `@triad/std` へ移設（`Json.stringify` も追加し循環参照例外を `Result` 化） |
| 2 | 4 基盤権限のテストヘルパ非対称（[packages/core/src/internal.ts:1515-1534](../packages/core/src/internal.ts#L1515-L1534)） | `t.alloc()` / `t.ffi()` / `t.spawn()` はあるが `t.js()` が無い | **Stage 5A**: `Test.js(): Js` を追加し 4 基盤権限すべてをテスト内で取得可能にする |
| 3 | `t.traps` / `t.trapsAsync` 失敗 detail の `actualCode: null`（[packages/core/src/internal.ts:1469,1489](../packages/core/src/internal.ts#L1469-L1489)） | トラップ未発生時の診断 detail に `null` を出力（テスト参照は [contracts-and-emit.test.ts:766](../packages/compiler/test/contracts-and-emit.test.ts#L766) の 1 箇所のみ） | **Stage 5A**: 未発生時は `actualCode` キー自体を省略し、公開 JSON 契約から `null` を一掃する |
| 4 | C ヘッダ検査の `sz_` 識別子名残（[headercheck.ts:501,522-524](../packages/compiler/src/headercheck.ts#L501-L524)） | 内部 C 識別子に `__triad_sz_*` が残存 | **Stage 5A**: `__triad_hc_*` へ改名してプレフィックスを統一する |
| 5 | 所有ハンドルの解放メソッド不統一・三重並存（[packages/core/src/index.ts:98-361](../packages/core/src/index.ts#L98-L361)） | `Vec`/`Pool`/`Arena`/`OwnedStruct`/`Ring*`/`CHandle`/`Port` は `Disposable` + `dispose()`、`Resource<T>`（[L301-L307](../packages/core/src/index.ts#L301-L307)）は `[Symbol.dispose]()` のみ、`RtAudioBox<S>`（[L334-L360](../packages/core/src/index.ts#L334-L360)）は `free()` + `dispose()` + `[Symbol.dispose]()` + `RtAudioKernel.free()` の 4 経路が並存 | **Stage 5B（`@triad/audio` 整備と同時）**: `RtAudioBox.free()` と `RtAudioKernel.free(box)` を廃止して `Disposable`（`dispose()` + `[Symbol.dispose]()`）へ統一し、`Resource<T>` 側の `dispose()` 整合も確定する |
| 6 | `strict`/`rt` `Option` の `T \| null` と `T \| undefined` 二重保持（[strict-types.ts:52,79,174](../packages/compiler/src/strict-types.ts#L52-L178) 他 12 ファイル） | `strict-resolve` / `strict-body` / `ir-lower` / `gendesc` / C・Wasm マーシャラ等が `null` と `undefined` の両系統を分岐保持 | **Stage 5C**: `strict`/`rt` の Option を **`T \| undefined` 一本へ統一**（`NULL_T` / `nullish` 二重分岐を撤去しコンパイラを簡素化；`managed` 層は TS 標準どおり `null` 許容を維持） |
| 7 | `strict`/`rt` タグ付きユニオンの判別子 `readonly kind` 固定（[strict-resolve.ts:194-211](../packages/compiler/src/strict-resolve.ts#L194-L211) 他 14 ファイル） | `taggedUnion` の判別子名が `kind` にハードコードされており、TS 標準で一般的な `type` / `tag` / `status` 等を使えない | **Stage 5C**: 全バリアントで一意に定まる `readonly` 文字列リテラルプロパティを自動検出して `StrictType.taggedUnion` に `discriminant: string` を保持するよう一般化（`Result<T, E>` は `kind` のまま維持） |

- **各フェーズ配置の根拠**:
  - **1–4（Stage 5A）**: 影響箇所が 1〜2 ファイルに限られ、`@triad/std` 導入や公開 API 確定と合わせて破壊的波及を抑えながら最初に片付けられる。
  - **5（Stage 5B）**: `RtAudioBox` / `RtAudioKernel` 周りは `@triad/audio` 導入時にテスト・呼び出し側を一括見直しするため 5B に集約する。
  - **6–7（Stage 5C）**: `NULL_T`/`nullish` は `compiler/src` の 12 ファイル、`taggedUnion` は 14 ファイル（`strict-*`・`ir-lower`・`prove-smt`・`gendesc`・`mutate`・`emit-c-*`・`wasm-runtime`）および多数の既存テストへ横断するため、Stage 5A/5B の機能追加と混ぜず 5C の言語仕様クリーンアップとして専用スライスで一括実施する。

### 5.2 Szigyr 由来だが TriadScript でも正当に維持すべき設計

1. **専用 `test(name, (t) => ...)` ランナー**:
   - `--backend=c|wasm|both` 差動実行・`live_allocs` 自動リーク検査・`t.withAllocBudget`・`t.forAll` `GenDesc` 注入・単一 C ビルド `mutate` は単一試験ハーネス上で密に連携しており、Vitest 等への単純置換はできない基盤資産として維持する。
2. **`divTrunc` / `rem` / `wrapAdd` / `wrapSub` / `wrapMul` と `E2007`（整数 `/` 禁止）**:
   - C11 のゼロ除算 / `INT_MIN / -1` UB 回避および浮動小数除算との取り違え防止に不可欠であり、`managed` 層からの誤呼び出しも [strict-check.ts:658-673,818-828,1057-1065,1131-1140](../packages/compiler/src/strict-check.ts#L818-L828)（検証: [strict-check.test.ts:395-420](../packages/compiler/test/strict-check.test.ts#L395-L420)）で既に `E4001` として静的に防止済み。
3. **`Resource.borrow()` / `.get()` / `.ownWith()` の分離**:
   - [strict-calls.ts:1515,1526](../packages/compiler/src/strict-calls.ts#L1515-L1526) および [internal.ts:1826-1835](../packages/core/src/internal.ts#L1826-L1835) の通り、`borrow()` は `Owned` 値の借用返却、`get()` は `Ptr`/`ConstPtr`（`Copy`）値の取得専用であり、所有権モデル上の意図的な役割分離である。また `ownWith` はクロージャ非対応の `strict`/`rt` で文脈値を渡すために不可欠な設計として維持する。
4. **`E2004`（暗黙 truthiness 禁止）・`E1007`（`throw`/`try`/`catch` 禁止 → `Result`）・`E5001`（ambient global / `JSON.parse` 禁止 + `JSON.stringify` 許可）・`E2010`（`Port` メッセージの `undefined` 禁止）**:
   - AI 生成コードの典型的バグ（`0`/`""` 誤判定、未捕捉例外、暗黙グローバル状態、`Port.recv()` の番兵 `undefined` との衝突）を防ぐ中核ガードレールとして維持する。

---

## 6. Stage 5A 実装スライスと検証基準

| スライス | スコープ | 主な変更・新規ファイル | 完了条件・検証 |
| --- | --- | --- | --- |
| **Slice 5A-1** | `@triad/core` 最小拡張 ＋ `u8` 一括バイト転送 ＋ 小掃除 | `packages/core/src/index.ts`, `packages/core/src/internal.ts`, `ast-utils.ts`, `type-analysis.ts`, `strict-calls.ts`, `emit-c-napi.ts`, `wasm-runtime.ts`, `headercheck.ts`, `contracts-and-emit.test.ts` | `HostCaps`, `JsError`, `Js.try`/`tryAsync`（`Trap` 非捕捉・`E3007` 維持）, `createHostJs` (`E5003`), `Test.js()`, `Slice<u8>.toBytes`/`copyFromBytes`, `Vec<u8>.extendFromBytes` を C/Wasm 両バックエンドで検証＋`actualCode` キー省略統一・`__triad_hc_*` 改名 |
| **Slice 5A-2** | `@triad/std` パッケージ構築 ＋ `Json` 移設 | *(新規)* `packages/std/{package.json,src/*}` (`Fs`/`Proc`/`Clock`/`Random`/`Log`/`Json` + `Fake*` + `@triad/std/node` + `node.d.ts`), `packages/core/src/index.ts` (`Json` 削除), `pkg-resolve.ts`, `ts-host.ts`, `strict-calls.ts`, `explain.ts`, 既存 `Json` 参照テスト更新 | 無改造 `tsc --noEmit`（`"types": []`）・`triad check` ゼロエラー、`@triad/std` 実 I/O ＋ `Fake*` 単体テスト・権限不変条件（`E4006`/`E5002`/`E6002`/`E5003`）テスト |
| **Slice 5A-3** | Node `--mode=app` ＋ `triad run` | `build-common.ts`, `build-node.ts`, `build-browser.ts`, `cli.ts` (`HostCaps` 拡張、`@triad/std` バンドル、`main` 検証、実行ラッパ、`.triad-cache/run`、`triad run [--json]`) | `triad build --target=node --mode=app` 単体起動（引数透過・終了コード・`Trap` 異常終了・`stop()` 完走）、`triad run` / `--json` / キャッシュ無効化・Wasm バックエンド検証 |
| **Slice 5A-4** | `examples/gzlog` 構築と一気通貫検証 | *(新規)* `examples/gzlog/{tsconfig.json,zlib.c.d.ts,zlib.ts,parse.ts,core.ts,main.ts}` | `tsc -p examples/gzlog/tsconfig.json --noEmit`、`triad check`、`triad test --backend=c`、`triad prove --strict`、`triad build --target=node --mode=app --release`、`triad run` の全通過確認 |

### 完了時検証コマンド（Stage 5A 完了時）
- `pnpm run typecheck`
- `pnpm run typecheck:sample`
- `pnpm exec tsc -p examples/gzlog/tsconfig.json --noEmit`
- `pnpm test`（既存全テスト + Stage 5A 新規テスト全件パス）
- `examples/gzlog` に対する `triad check` / `triad test` / `triad prove --strict` / `triad build --target=node --mode=app --release` / `triad run`
