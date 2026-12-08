# TriadScript Stage 5 詳細設計

作成日: 2026-11-30  
ステータス: **Stage 5 全完了（5A: `5351563` / 5B-1: `f9d4b49` / 5C-1: `462aba9` / 5B-2: `ccb3bd9` / 5C-2a: `76a28b4` / 5C-2b 最適化＋言語コア凍結: `27fb76e`）**  
親ドキュメント: [DESIGN-v0.md](DESIGN-v0.md) / [STAGE3-DESIGN.md](STAGE3-DESIGN.md) / [STAGE4-DESIGN.md](STAGE4-DESIGN.md) / [REFACTOR-PLAN.md](REFACTOR-PLAN.md) / [ODIN-EVALUATION.md](ODIN-EVALUATION.md) / [AGENTS.md](../AGENTS.md)

> [!NOTE]
> Stage 5 完了後の追記: パッケージ名を `@triad/*` から `@kw4r3n/triad-*` へ改称し、Linux に加え macOS / Windows サポート、`--target=native`、`@kw4r3n/triad-std/native`、`@kw4r3n/triad-sdl/native`、飽和変換 `satI8..satU64` / `satUsize`、`bytes()` / `Ptr` ヘルパ、`Display` のリサイズ・`textInput`・クリップボードを追加しています。最新仕様は [AI-GUIDE.md](AI-GUIDE.md) / [LANGUAGE.md](LANGUAGE.md) を参照してください。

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
  - `Test`（[L1515-L1534](../packages/core/src/internal.ts)）へ `js(): Js` を追加し、`t.alloc()` / `t.ffi()` / `t.spawn()` と合わせて 4 基盤権限すべてをテスト内で取得可能にする。なお `Test.js()` は `t.alloc()` 同様にトラップし得ず `Pos` 引数を取らないため、[emit-managed.ts:91-100](../packages/compiler/src/emit-managed.ts#L91-L100) の `TEST_METHOD_ARITY` への登録は不要とする。
- **コンパイラ側の最小追従**:
  - [ast-utils.ts:102](../packages/compiler/src/ast-utils.ts#L102): `CAP_MINTER_NAMES` に `"createHostJs"` を追加し、[overlay-boundary.ts:566,621,635,783](../packages/compiler/src/overlay-boundary.ts#L566-L783) の `E5003` でユーザコードからの直接生成を禁止する。
  - [type-analysis.ts:115-158](../packages/compiler/src/type-analysis.ts#L115-L158): `CORE_CONTAINER_MUTATORS`（`Slice` に `"copyFromBytes"`、`Vec` に `"copyFromBytes"`, `"extendFromBytes"`）と `REF_MUTATING_METHODS` に `"copyFromBytes"`, `"extendFromBytes"` を追加し、契約純粋性（`E6002`）と `Ref<T>` 書き換え禁止（`E3006`）を自動連携させる。
  - [strict-calls.ts](../packages/compiler/src/strict-calls.ts): `Json` 特別扱い（[L429](../packages/compiler/src/strict-calls.ts#L429), [L1040-L1043](../packages/compiler/src/strict-calls.ts), [L1827](../packages/compiler/src/strict-calls.ts)）を削除し、`toBytes` / `copyFromBytes` / `extendFromBytes` の `strict`/`rt` 内呼び出しを `E4001`（`managed`-only）で拒否する。
  - [emit-c-napi.ts:1040-1151](../packages/compiler/src/emit-c-napi.ts) および [wasm-runtime.ts:2070-2187](../packages/compiler/src/wasm-runtime.ts): 要素型が `t.elem.k === "num" && t.elem.name === "u8"` のハンドルクラスにのみ `toBytes` / `copyFromBytes` / `extendFromBytes` を生成する。N-API は `napi_get_typedarray_info`（`napi_uint8_array`、非 `Uint8Array` は `T003`）＋ `memcpy` / `napi_create_typedarray`、Wasm はリニアメモリ `Uint8Array.subarray`/`set`/`slice` を用い、長さ不一致 `T002`、空長 `len === 0` でのゼロ長ガード、`extendFromBytes` での再確保 OOM `T006` 保護および `Vec` 容量拡張と整合させる。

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

Stage 5B は依存境界とリスク分離（純計算・ネットワーク・Browser Audio 先行 vs SDL3 ネイティブ GUI/Audio 後行）のため **5B-1** と **5B-2** の 2 段階に分割し（5B-D1、詳細設計は §7・§9）、さらに設計の綺麗さと手戻り防止のため言語仕様クリーンアップを **5C-1** として 5B-2 に先行させた（**5B-1（完了）→ 5C-1（完了・§8）→ 5B-2（完了・§9）→ 5C-2（完了: `27fb76e`・§10）**）：

- **Stage 5B-1（完了: `f9d4b49` — ネットワーク・計算コア・Browser `--mode=app`・`@triad/audio` 基盤）**:
  - 所有ハンドルの解放 API を整理し、`RtAudioBox.free()` / `RtAudioKernel.free(box)` / `RtAudioKernel.render(box, ...)` を廃止して `Disposable`（`box.dispose()` / `using`）＋ `box.render()` へ一本化した（`Resource<T>` は `using` 専用を維持、§5.1 #5 / §7.2）。
  - `@triad/std` へ `HttpClient` / `Net`（`fetch` + `AsyncDisposable` な `serve` + `FakeNet`）・純粋モジュール `Url`・`@triad/std/browser`・fdlibm 移植の `"use rt"` モジュール `@triad/std/detmath` を追加し、外部 `.ts` パッケージ内 `"use owned"` / `"use rt"` モジュールの汎用 1-TU 取り込みを実装した（§7.3）。
  - Browser `--mode=app`（副作用なし `app.js` `load`/`start` ＋ `boot.js` ＋最小 `index.html` ＋ `HostCaps.audioWorklet`）と `@triad/audio` / `@triad/audio/web`・統合アプリ `examples/web-synth`（Playwright E2E 含む）を構築・検証した（§7.4–§7.6）。
- **Stage 5C-1（完了: `462aba9` — 言語仕様クリーンアップ、Slice 5C-1a `acb5687` / Slice 5C-1b `462aba9`・詳細: §8）**:
  - `strict`/`rt` `Option` の `T | undefined` 一本化（`NULL_T` / `null` リテラル・型全面廃止、§5.1 #6 / §8.2）。
  - `strict`/`rt` `taggedUnion` の任意判別子化（`readonly` 文字列リテラル 1 個一意必須、§5.1 #7 / §8.3）。
  - `emit-managed-mutate.ts:697` の旧 `"free"` 残滓削除（§8.2）。
- **Stage 5B-2（完了: `ccb3bd9` — 共有 SDL3 ネイティブ基盤・`@triad/display`・`examples/synth-pad`、詳細: §9）**:
  - `packages/sdl`（`@triad/sdl`）に薄い共有 C N-API アドオン（`SDL_INIT_AUDIO`/`SDL_INIT_VIDEO` 参照カウント、既存 `RtAudioBox.boxPtr`/`renderCAddr` 経由の RT オーディオコールバック、2D 描画/イベント）を集約し、コンパイラ本体 `packages/compiler/src` を SDL3 非依存のまま保つ。
  - `createSdlAudio(host)`（`@triad/audio/sdl`）および `createSdlDisplay(host)`（`@triad/display/sdl`）は対称な `host: { readonly js: Js }` を受け取り、Node `--backend=wasm` 下の `createSdlAudio.openOutput()` では `renderCAddr === 0n` を検出して `ENOTSUP` を返す。
  - `packages/display`（`@triad/display`, `@triad/display/web`, `@triad/display/sdl`, `FakeDisplay`）を新設し、共通 `dsp.ts`（`"use owned"`/`"use rt"`）＋ `core.ts` を SDL3 デスクトップと Browser（Canvas + WebAudio）で共有するクロスプラットフォーム最小統合アプリ `examples/synth-pad` で検証する。
- **Stage 5C-2（完了: 5C-2a `76a28b4` / 5C-2b `27fb76e` — 回帰ベンチ・`E2015`・先送り群 ADR・言語コア凍結、詳細: §10）**:
  - **5C-2a（ゲート 1 完了: `76a28b4`＋実測記録済み）**: 独立回帰ベンチ `bench/workloads/`（`t1`–`t5`, `m` ＋ Rust 参照）を移植して C dev / C `--release` / Wasm dev / Wasm `--release`（＋証明除去数 `provedEliminated`＋ Rust 比較）の実性能ベースラインを計測し、`Result<T, E>` 未使用診断（`E2015`）の実装と、先送り 5 群（`OwnedCell<T>`・`managed` 直接コンテナ生成・`SoaVec`・`BitSet`・`GrowArena`・`Distinct`/`sizeOf`）の公式見送り確定（ADR）を完了した。
  - **5C-2b（ゲート 2 完了: `27fb76e`）**: 5C-2a の実測レポートと実需（`examples/{gzlog,web-synth,synth-pad}` および `bench/workloads/`）に基づき、`FixedArray<T, N>` / `SmallVec<T, N>` の見送り・最適化・言語コア凍結をもって Stage 5 を完了した。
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
   - N-API（[emit-c-napi.ts:1040-1151](../packages/compiler/src/emit-c-napi.ts)）と Wasm（[wasm-runtime.ts:2070-2187](../packages/compiler/src/wasm-runtime.ts)）は `u8` クラス限定でメソッドを生成し、引数非 `Uint8Array` の `T003`・長さ不一致の `T002`・空スライスでの `memcpy(NULL, ..., 0)` 回避（`len > 0` ガード）・Wasm メモリ再割当 OOM `T006` 保護を必ず揃える。
3. **`Js.try` / `Js.tryAsync` の `Trap` 非捕捉と所有権境界**:
   - `Js.try` / `Js.tryAsync` は `isTrap(e)` を決して `Result.err` に変換せず即再送出し、契約違反（`T004`/`T005`/`T010`）・所有権違反（`T008`/`T013`）・OOM（`T006`）の握り潰しを防ぐ。
   - [managed-ownership.ts:185-210](../packages/compiler/src/managed-ownership.ts#L185-L210) の `isSyncExemptCallback` には追加しない（外側の所有ハンドル捕捉を `E3007` で防ぐ）。また `createHostJs` は [ast-utils.ts:102](../packages/compiler/src/ast-utils.ts#L102) の `CAP_MINTER_NAMES` へ登録し、[overlay-boundary.ts:566,621,635,783](../packages/compiler/src/overlay-boundary.ts#L566-L783) の `E5003` 検査を効かせる。
4. **`Json` の `@triad/core` → `@triad/std` 移設に伴う既存参照更新**:
   - [strict-calls.ts:429,1040-1043,1827](../packages/compiler/src/strict-calls.ts) の `Json` 特別扱いを整理し、[explain.ts:53,336](../packages/compiler/src/explain.ts#L53) のメッセージ表現と、既存テスト（[overlay.test.ts:1019,1028](../packages/compiler/test/overlay.test.ts#L1019-L1028), [variance-and-query.test.ts:870](../packages/compiler/test/variance-and-query.test.ts#L870), [fixtures/sample/good.ts:4,47](../packages/compiler/test/fixtures/sample/good.ts#L4-L47)）の import 先を `@triad/std` へ更新する。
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

| # | 対象と現行箇所 | 現行の課題・対応前の状態 | 解消時期・到達設計 |
| --- | --- | --- | --- |
| 1 | `@triad/core` の `Json` 仮置き（旧 [packages/core/src/index.ts](../packages/core/src/index.ts) → [packages/std/src/json.ts](../packages/std/src/json.ts)） | `// shortcut:` の通り `@triad/std` 未整備期の仮置きだった | **完了（Stage 5A `5351563`）**: `@triad/std` へ移設し `Json.stringify`（循環参照等 `Result` 化）を追加済み |
| 2 | 4 基盤権限のテストヘルパ非対称（[packages/core/src/internal.ts:1544-1568](../packages/core/src/internal.ts)） | `t.alloc()` / `t.ffi()` / `t.spawn()` に対して `t.js()` が無かった | **完了（Stage 5A `5351563`）**: `Test.js(): Js` を追加し 4 基盤権限すべてをテスト内で取得可能にした |
| 3 | `t.traps` / `t.trapsAsync` 失敗 detail の `actualCode: null`（[packages/core/src/internal.ts:1483-1527](../packages/core/src/internal.ts)・[contracts-and-emit.test.ts:759](../packages/compiler/test/contracts-and-emit.test.ts#L759)） | トラップ未発生時の診断 detail に `null` を出力していた | **完了（Stage 5A `5351563`）**: 未発生時は `actualCode` キー自体を省略し公開 JSON 契約から `null` を一掃済み |
| 4 | C ヘッダ検査の `sz_` 識別子名残（[headercheck.ts:501,522-524](../packages/compiler/src/headercheck.ts#L501-L524)） | 内部 C 識別子に `__triad_sz_*` が残存していた | **完了（Stage 5A `5351563`）**: `__triad_hc_*` へ改名してプレフィックスを統一済み |
| 5 | 所有ハンドルの解放・実行メソッド不統一と重複（[packages/core/src/index.ts:106-410](../packages/core/src/index.ts#L106-L410)） | `Vec`/`Pool`/`Arena`/`OwnedStruct`/`Ring*`/`CHandle`/`Port` は `Disposable` + `dispose()`、`Resource<T>`（[L355-L361](../packages/core/src/index.ts#L355-L361)）は `[Symbol.dispose]()` のみ、`RtAudioBox<S>`（[L388-L399](../packages/core/src/index.ts#L388-L399)）は `free()` + `dispose()` + `[Symbol.dispose]()`、`RtAudioKernel<S>`（[L402-L410](../packages/core/src/index.ts#L402-L410)）は重複 `render(box, ...)` + `free(box)` が並存していた | **完了（Stage 5B-1 `dd02067` / `f9d4b49`）**: `RtAudioBox.free()`・`RtAudioKernel.free(box)`・`RtAudioKernel.render(box, ...)` を廃止し `box.dispose()` / `using`（`[Symbol.dispose]()`）/ `box.render()` へ一本化済み。`Resource<T>` は `using` 専用（`[Symbol.dispose]()` のみ）を確定維持 |
| 6 | `strict`/`rt` `Option` の `T \| null` と `T \| undefined` 二重保持（[strict-types.ts:52,78](../packages/compiler/src/strict-types.ts#L52-L78) 他 12 ファイル） | `strict-resolve` / `strict-body` / `ir-lower` / `gendesc` / C・Wasm マーシャラ等が `null` と `undefined` の両系統を分岐保持 | **完了（Stage 5C-1a `acb5687`・§8.2）**: `NULL_T` と `StrictType.option.nullish` を撤去して **`T \| undefined` 一本へ統一済み**。`strict`/`rt` 内の `null` 型・リテラルを全面禁止（`E4002` で `undefined` 案内）し、`managed` 境界への `null` 渡しは厳格 `T003` トラップを維持（`managed` 層と C FFI `Ptr.null<T>()`・`GenDesc` は非破壊） |
| 7 | `strict`/`rt` タグ付きユニオンの判別子 `readonly kind` 固定（[strict-resolve.ts:181-225](../packages/compiler/src/strict-resolve.ts#L181-L225) 他 14 ファイル） | `taggedUnion` の判別子名が `kind` にハードコードされており、TS 標準で一般的な `type` / `tag` / `status` 等を使えない | **完了（Stage 5C-1b `462aba9`・§8.3）**: 全バリアントで一意に定まる `readonly` 文字列リテラルプロパティが **ちょうど 1 個** 定まる場合のみ採用して `StrictType.taggedUnion.discriminant: string` を保持済み（0 個・重複・2 個以上競合は `E4002`、`Result<T, E>` は組み込み `kind` 維持） |

- **各フェーズ配置の根拠**:
  - **1–4（Stage 5A — 完了）**: 影響箇所が 1〜2 ファイルに限られ、`@triad/std` 導入や公開 API 確定と合わせて破壊的波及を抑えながら最初に片付けた。
  - **5（Stage 5B-1 — 完了）**: `RtAudioBox` / `RtAudioKernel` 周りは `@triad/audio` 導入時にテスト・C/Wasm/Browser ランタイム・呼び出し側を一括見直しするため 5B-1 冒頭スライスで完了した。
  - **6–7（Stage 5C-1 — 完了: `acb5687` / `462aba9`）**: `NULL_T`/`nullish` は `compiler/src` の 12 ファイル、`taggedUnion` は 14 ファイル（`strict-*`・`ir-lower`・`prove-smt`・`gendesc`・`mutate`・`emit-c-*`・`wasm-runtime`）および多数の既存テストへ横断するため、Stage 5B-2（SDL3/`@triad/display`）着手前に言語仕様を確定・実装して手戻りを防いだ。

### 5.2 Szigyr 由来だが TriadScript でも正当に維持すべき設計

1. **専用 `test(name, (t) => ...)` ランナー**:
   - `--backend=c|wasm|both` 差動実行・`live_allocs` 自動リーク検査・`t.withAllocBudget`・`t.forAll` `GenDesc` 注入・単一 C ビルド `mutate` は単一試験ハーネス上で密に連携しており、Vitest 等への単純置換はできない基盤資産として維持する。
2. **`divTrunc` / `rem` / `wrapAdd` / `wrapSub` / `wrapMul` と `E2007`（整数 `/` 禁止）**:
   - C11 のゼロ除算 / `INT_MIN / -1` UB 回避および浮動小数除算との取り違え防止に不可欠であり、`managed` 層からの誤呼び出しも [strict-check.ts:658-673,818-828,1057-1065,1131-1140](../packages/compiler/src/strict-check.ts#L818-L828)（検証: [strict-check.test.ts:395-420](../packages/compiler/test/strict-check.test.ts#L395-L420)）で既に `E4001` として静的に防止済み。
3. **`Resource.borrow()` / `.get()` / `.ownWith()` の分離**:
   - [strict-calls.ts:1515,1526](../packages/compiler/src/strict-calls.ts) および [internal.ts:1826-1835](../packages/core/src/internal.ts) の通り、`borrow()` は `Owned` 値の借用返却、`get()` は `Ptr`/`ConstPtr`（`Copy`）値の取得専用であり、所有権モデル上の意図的な役割分離である。また `ownWith` はクロージャ非対応の `strict`/`rt` で文脈値を渡すために不可欠な設計として維持する。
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

---

## 7. Stage 5B-1 詳細設計（確定: 5B-D1–D6）

Stage 5A（`5351563`）で確定したワークスペース運用・能力境界・Node App 実行モデルの上に、Browser App・非 SDL ネットワーク/数学標準ライブラリ・Web Audio 拡張パッケージを最小かつ一貫した形で構築する。

### 7.1 グリル確定判断（5B-D1–D6）

1. **5B-D1（5B-1 / 5B-2 の 2 段階分割）**:
   - **Stage 5B-1（先行）**: 解放 API 統一（`RtAudioBox`/`RtAudioKernel`）・`@triad/std` 拡充（`HttpClient` / `Net` / `FakeNet` / `Url` / `@triad/std/browser` / `@triad/std/detmath`）・汎用 1-TU 外部 `.ts` パッケージ取り込み・Browser `--mode=app`・`@triad/audio`（`packages/audio/` ＋ `@triad/audio/web`）・統合リファレンス `examples/web-synth`。
   - **Stage 5B-2（後続）**: 共有 SDL3 ネイティブバインディング基盤・`@triad/audio/sdl`・`@triad/display`（`Display` / `Surface` / `Event` / `FakeDisplay`、ブラウザ Canvas/Web 実装＋SDL3 ネイティブ実装）・GUI/Audio 実アプリ。
2. **5B-D2（所有ハンドル解放 API の統一）**:
   - `RtAudioBox.free()`・`RtAudioKernel.free(box)`・`RtAudioKernel.render(box, out, frames)` を廃止し、`box.dispose()` / `using`（`[Symbol.dispose]()`）/ `box.render(out, frames)` へ一本化する。
   - `Resource<T>` は意図されたスコープ固定設計のまま `using` 専用（`[Symbol.dispose]()` のみ、`.dispose()` は追加しない）を維持する。
3. **5B-D3（`@triad/std` 5B-1 拡充と汎用 1-TU 外部パッケージ取込）**:
   - ネットワーク権限を最小権限の継承階層 **`HttpClient extends Capability`**（`fetch`）と **`Net extends HttpClient`**（`serve`）に分離し、ブラウザや発信専用コードに待受権限（`Net`）を求めない設計とする。
   - HTTP 本文は **`HttpBody = string | Uint8Array`** へ統一し、`szigyr` 由来の重複 API `serveRaw` は作らない。`HttpServer` は `AsyncDisposable` とする。
   - `@triad/std/browser`（`createBrowserStd(host)`）・純粋関数モジュール `Url`・`"use rt"` fdlibm 移植モジュール `@triad/std/detmath` を追加する。`detmath` 用に `@triad/std` 固有の特別扱いをコンパイラへ書かず、`"use owned"` / `"use rt"` を含む外部 `.ts` パッケージの **汎用 1-TU 取り込み** として実装する。
4. **5B-D4（Browser `--mode=app` と `HostCaps.audioWorklet`）**:
   - `app.js` はトップレベル副作用なしで `load()` と `start()` を export し、`triad-worker.js` や Worklet ローダによる自己/チャンク再インポート時の二重起動を防ぐ。エントリ自動起動は `boot.js` と最小 `index.html` に分離する。
   - `HostCaps` へ DOM 型非依存の任意フィールド `readonly audioWorklet?: RtAudioWorkletHost` を追加し、Browser `load()` から `@triad/audio/web` へ Worklet 生成能力を渡せるようにする（Node/Test 環境では `undefined`）。
5. **5B-D5（`@triad/audio` 独立ワークスペースパッケージ）**:
   - [AGENTS.md §2](../AGENTS.md)（メディア権限をコンパイラ本体へ内蔵しない）に従い `packages/audio/` を新設する。コア契約 `@triad/audio`（`Audio`, `AudioStream extends AsyncDisposable`, `AudioConfig`, `FakeAudio`）とブラウザ実装 `@triad/audio/web`（`createWebAudio(host)`、`AudioContext`・`OfflineAudioContext`・`AudioWorklet` 両対応）を 5B-1 で実装し、SDL3 実装 `@triad/audio/sdl` は 5B-2 へ送る。
6. **5B-D6（統合リファレンス `examples/web-synth`）**:
   - 単独アプリを量産せず、`examples/web-synth/` 1 箇所に Node サーバー（`Net.serve` 静的配信＋`/api/preset` JSON API）と Browser `--mode=app` クライアント（`detmath`・`Ring`・`@triad/audio/web`・`HttpClient.fetch`）を統合し、Node 試験＋Playwright `chromium_headless_shell` E2E で全層結合を検証する。

---

### 7.2 解放 API 統一（§5.1 #5）と `HostCaps.audioWorklet`

#### 7.2.1 `RtAudioBox` / `RtAudioKernel` 一本化対象
- **`@triad/core` 型定義（[packages/core/src/index.ts:320-381](../packages/core/src/index.ts#L320-L381)）**:
  - `RtAudioBox<S>` から `free(): void` を削除し、`render(out: Float32Array, frames: usize): void`、`dispose(): void`、`[Symbol.dispose](): void` に一本化する。
  - `RtAudioKernel<S>` から `render(box: RtAudioBox<S>, out: Float32Array, frames: usize): void` と `free(box: RtAudioBox<S>): void` を削除し、`id`・`renderCAddr`・`init(state: S): RtAudioBox<S>` に整理する。
  - `Resource<T>`（[L320-L327](../packages/core/src/index.ts#L320-L327)）は `using` 専用（`[Symbol.dispose]()` のみ）として据え置く。
- **コンパイラ・ランタイム整合**:
  - [packages/compiler/src/type-analysis.ts:158-159](../packages/compiler/src/type-analysis.ts#L158-L159): `REF_MUTATING_METHODS` 等の `free` エントリを棚卸しし、`RtAudioBox.render` 等必要なミューテーティングメソッドだけを残す。
  - [packages/compiler/src/emit-c-napi.ts:2461-2462](../packages/compiler/src/emit-c-napi.ts): N-API カーネル生成オブジェクトから `render` / `free` プロパティを除去する（ボックス側の `dispose` / `render` を使用）。
  - [packages/compiler/src/build-common.ts:207-208,241-242](../packages/compiler/src/build-common.ts#L207-L208): `buildNode` / `buildBrowser` 共通カーネルラッパの `kernel.render(box, ...)` / `kernel.free(box)` 委譲を削除する。
  - [packages/compiler/src/wasm-runtime.ts](../packages/compiler/src/wasm-runtime.ts): L3267 付近の Wasm `RtAudioKernel` オブジェクトから `free(box)` / `render(box, ...)` を除去し、`box.dispose()` / `[Symbol.dispose]()` / `box.render()` に揃える。
  - [packages/compiler/src/build-browser.ts:117](../packages/compiler/src/build-browser.ts#L117): AudioWorklet クリーンアップ呼び出し `this._box.free()` を `this._box.dispose()` へ更新する。
  - 既存の `rtAudioKernel` 関連テストで `.free()` / `kernel.render(box, ...)` / `kernel.free(box)` を呼んでいる箇所をすべて `box.dispose()` / `using` / `box.render()` へ一括移行する。

#### 7.2.2 `HostCaps.audioWorklet?: RtAudioWorkletHost`
- [packages/core/src/index.ts:133](../packages/core/src/index.ts#L133) の `HostCaps` へ任意プロパティ `readonly audioWorklet?: RtAudioWorkletHost` を追加する。
- `"types": []` 不変条件（無改造 `tsc --noEmit` 互換）を保つため、`RtAudioWorkletHost` やその生成メソッド型には DOM 型（`BaseAudioContext`, `AudioWorkletNode` 等）を一切含めず、`ctx: unknown` と `RtAudioKernel<S>`・`S`・オプションを受ける最小の構造インターフェースとして定義する。
- Browser `load()`（[packages/compiler/src/build-browser.ts:516-540](../packages/compiler/src/build-browser.ts#L516-L540)）は既存の `browserCorePlugin` / Worklet ランタイム接続（[L573-592](../packages/compiler/src/build-browser.ts#L573-L592)）を `host.audioWorklet` としても注入し、`@triad/audio/web` が `host.audioWorklet` 経由で Compiled Wasm RT カーネルを AudioWorklet 上へマウントできるようにする。Node / テスト環境では `host.audioWorklet` は `undefined` とする。

---

### 7.3 `@triad/std` 5B-1 拡充と汎用 1-TU 外部パッケージ取込

#### 7.3.1 `HttpClient` / `Net` / `FakeNet` / `Url`（`packages/std/`）
- [packages/std/src/types.ts](../packages/std/src/types.ts) および新規モジュールへ以下を追加する（すべて標準 `Capability` 継承・`"types": []` 準拠、`node:*` 型非露出）：
  - **`HttpClient extends Capability`**:
    - `fetch(req: string | HttpRequest): Promise<Result<HttpResponse, IoError>>`
    - `HttpRequest`: `{ readonly url: string; readonly method?: "GET" | "POST" | "PUT" | "DELETE" | "PATCH" | "HEAD"; readonly headers?: Readonly<Record<string, string>>; readonly body?: HttpBody }`
    - `HttpResponse`: `{ readonly status: number; readonly headers: Readonly<Record<string, string>>; readonly body: Uint8Array; text(): string; json<T = unknown>(): Result<T, ParseError> }`（または同等の欠損なし・例外非送出契約）
    - `HttpBody = string | Uint8Array`
  - **`Net extends HttpClient`**:
    - `serve(opts: ServeOptions, handler: (req: IncomingHttpRequest) => HttpResponseInit | Promise<HttpResponseInit>): Result<HttpServer, IoError>`
    - `HttpServer extends AsyncDisposable`: `readonly port: number`, `readonly url: string`, `close(): Promise<void>`, `[Symbol.asyncDispose](): Promise<void>`
    - `@triad/std/node`（[packages/std/src/types.ts](../packages/std/src/types.ts) 対比で `node.ts` / `node.d.ts` を拡張）は `node:http` と Web 標準 `fetch` で実装する。
  - **`FakeNet`**:
    - `@triad/std` 本体に純 TS 実装として提供（`Net` と `HttpClient` を両方満たすテスト用インメモリ実装。事前登録ルート/ハンドラ応答、リクエスト記録、ローカル `dispatch(req)` 検証、ホストソケット不使用・決定論実行）。
  - **`Url`**:
    - 純粋関数モジュール（能力不要・Browser/Node 共用）：`parse(raw: string): Result<UrlParts, ParseError>`、`format(parts: UrlParts): string` 等（相対 URL・クエリパラメータの解決と文字列化）。

#### 7.3.2 `@triad/std/browser`（`packages/std/src/browser.ts` + `browser.d.ts`）
- [packages/std/package.json](../packages/std/package.json) に `"./browser"` と `"./detmath"` の `exports` を追加する（`"./browser"` の `"types"` は `./src/browser.d.ts` を指し、DOM 型参照を完全に遮断）。
- `createBrowserStd(host: HostCaps): BrowserStd` を提供し、`{ clock: Clock; random: Random; log: Log; http: HttpClient }` を返す。
  - `Fs`・`Proc`・`Net.serve` はブラウザ実行環境に存在しないため `BrowserStd` の型自体に含めない。
  - 実装 `browser.ts` は `performance.now` / `Date.now` / `crypto.getRandomValues` / `console` / `globalThis.fetch` を最小のローカル構造型経由で呼び出し、`host.js` と合わせて権限発行源（`CAP_MINTER_NAMES` / `E5003`）と整合させる。

#### 7.3.3 `@triad/std/detmath`（fdlibm `"use rt"` 決定論算術モジュール）
- 前身 `/home/kw4/Work/Projects/Tools/szigyr/packages/std/detmath.szigyr` の fdlibm（IEEE-754 倍精度決定論実装）を、`packages/std/src/detmath.ts` として標準 TS 互換構文へ移植する（モジュール先頭に `"use rt"` を配置）。
- 初期公開関数群：`sin`, `cos`, `tan`, `atan`, `atan2`, `exp`, `log`, `log10`, `pow`, `tanh`（引数・戻り値は `f64`、純粋・非アロケーション）。
- `detmath` では TriadScript の「ビジネス境界エラーは `Result`・整数 `/` 禁止」という設計と競合させず、DSP 実数関数の IEEE-754 `NaN` / `±Infinity` 規約を保持することで C バックエンドと Wasm バックエンドのビットレベル再現性とゼロ分岐性能を両立する。

#### 7.3.4 汎用 1-TU 外部 `.ts` パッケージ取り込み（ハードコード排除）
- 現状の整理対象：
  - [pkg-resolve.ts:1-265](../packages/compiler/src/pkg-resolve.ts#L1-L265): `@triad/std` / `@triad/std/node` 個別関数に依存する解決ロジックをサブパス汎用解決ヘルパ（`package.json` `exports` の `.ts` / `.d.ts` 解決）へ拡充する。
  - [ts-host.ts:690-715](../packages/compiler/src/ts-host.ts#L690-L715): `makeVirtualConfigJson` の `fallbackPaths` で `@triad/std/*` や `@triad/audio` / `@triad/audio/*` 等を過剰ハードコードせず汎用的に解決できるよう整理する。
  - [test-runner.ts:95-160,261-308](../packages/compiler/src/test-runner.ts#L95-L160): 現在 `collectLocalTsGraph` は相対 import（`resolveLocalSpecifier`）のみを 1-TU グラフへ展開し、`resolveBareSpecifierFrom` で見つけた bare package specifier を 1-TU に取り込んでいない。
- **採用方針**:
  - `@triad/std/detmath` というパッケージ名をコンパイラへ一切ハードコードしない。
  - 解決された外部パッケージの `.ts` エントリファイル（相対 import だけでなくワークスペース/`node_modules` 解決された `.ts`）を先読みし、**`"use owned"` または `"use rt"` ディレクティブ（あるいはそれに依存する `strict`/`rt` 宣言）を含む場合のみ**、`collectLocalTsGraph`・ビルドグラフ（`build-common.ts`）・仮想 tsconfig（`ts-host.ts`）が汎用的に 1-TU コンパイル対象へ編入する。
  - 純粋 `managed` のみの外部 JS/TS パッケージ（`.d.ts` ＋ JS、あるいは `"use owned"` / `"use rt"` を含まないパッケージ）は従来通り外部 JS 境界として扱い、コンパイル不要部分の展開コストを抑える。

---

### 7.4 Browser `--mode=app`

1. **`validateAppMain` の共通化（`E2014`）**:
   - 現在 [build-node.ts:195-254](../packages/compiler/src/build-node.ts#L195-L254) にある `validateNodeAppMain` を [build-common.ts](../packages/compiler/src/build-common.ts) へ抽出し、`validateAppMain` として Node / Browser `--mode=app` の双方から共通利用する（`export function main(host?: HostCaps): void | number | Promise<void | number>` 契約および `E2014` 診断統一）。
2. **生成ファイル構成（[build-browser.ts](../packages/compiler/src/build-browser.ts)）**:
   - `triad build --target=browser --mode=app -o <dir> <entry.ts>` は以下を出力する：
     - **`app.js`（副作用なし ES モジュール）**: `export async function load(opts)`（既存の Browser Wasm・Worker・AudioWorklet ランタイムのロードと `createHostCaps` 配線＋`host.audioWorklet` 接続）と、`export async function start(opts)`（`load(opts)` 実行後に `mod.main(host)` を起動し、Promise 解決および数値終了コード・`Trap` 異常系をハンドルする）を export する。`app.js` トップレベルでの自動 `start()` 呼び出しは禁止し、`triad-worker.js` や `AudioWorklet` がモジュールを再ロードしても `main()` が二重起動しないことを保証する。
     - **`boot.js`**: `import { start } from "./app.js";` を呼び出す極小起動スクリプト（未捕捉エラー / `Trap` / 非ゼロ終了コードをわかりやすくコンソールと DOM へ出力）。
     - **`index.html`**: `<script type="module" src="./boot.js"></script>` と最小マウント先のみを含む静的 HTML（COI ヘッダなし環境の credit `MessagePort` と COI 有効環境の `SharedArrayBuffer` のどちらでも無変更で起動可能）。
     - **随伴バイナリ / Worklet / Worker**: 既存 [build-browser.ts:658-690](../packages/compiler/src/build-browser.ts#L658-L690) および [verifyBrowserBundleCleanliness](../packages/compiler/src/build-browser.ts#L224-L240)（Node 組み込み・コンパイラ依存混入ゼロ・`--release` 対応）をそのまま継承する。
3. **CLI 解除・既存テスト更新**:
   - [cli.ts:578](../packages/compiler/src/cli.ts#L578) の Browser `--mode=app` 暫定エラーを解除し、`buildBrowser` へ `--mode=app` を渡す。
   - [stage3-e.test.ts:344](../packages/compiler/test/stage3-e.test.ts#L344) の「`--target=browser --mode=app` が exit 2 を返す」旧アサーションを更新し、Browser `--mode=app` 正常生成（副作用なし `app.js` / `boot.js` / `index.html`）および `main` 欠落時の `E2014` 検証テストを追加する（`--mode=invalid` の exit 2 テストは維持）。

---

### 7.5 `@triad/audio`（`packages/audio/`）

- **パッケージ構成**:
  - `packages/audio/package.json`（パッケージ名 `@triad/audio`、exports: `.` → `./src/index.ts`, `./web` → `{ types: "./src/web.d.ts", import: "./src/web.ts", default: "./src/web.ts" }`）
  - `packages/audio/tsconfig.json`（`"types": []` 準拠）
- **コア契約 `@triad/audio`（`packages/audio/src/index.ts`）**:
  - `Audio extends Capability`: メディア専用 Capability 型。
  - `AudioConfig`: `{ readonly sampleRate: number; readonly channels: number; readonly bufferFrames?: number }`
  - `AudioStream extends AsyncDisposable`: `readonly sampleRate: number`, `readonly channels: number`, `start(): Promise<Result<void, IoError>>`, `stop(): Promise<Result<void, IoError>>`, `close(): Promise<void>`, `[Symbol.asyncDispose](): Promise<void>`（およびストリーム寿命に紐づく `RingTx<M>` / `RtAudioBox<S>` の安全解放統合）。
  - `FakeAudio`: 実音声デバイスを持たない環境向けの決定的テストダブル（`Audio` 互換＋`renderFrames(frames: number): Float32Array` 等により `triad test --backend=both` や単体テスト上で RT シンセ出力波形・メッセージ反映・`live_allocs === 0` を決定的検証可能）。
- **Web Audio バックエンド `@triad/audio/web`（`packages/audio/src/web.ts` + `web.d.ts`）**:
  - `createWebAudio(host: HostCaps, opts?: WebAudioOptions): Audio`（`host.audioWorklet` と `host.js` を利用して `Audio` を構築）。
  - **`AudioContext`（リアルタイム再生）＋ `OfflineAudioContext`（ヘッドレス自動検証）両対応**: 外部コンテキスト注入（`opts?.context`）を受け付け、Browser の `AudioWorkletNode` と TriadScript Wasm RT カーネル（`RtAudioKernel<S>` + `RingTx<M>`）を接続する。`web.d.ts` は DOM 型を含まず `"types": []` 下の `tsc --noEmit` で赤波線ゼロを維持する。

---

### 7.6 統合リファレンス `examples/web-synth`

単一ディレクトリ `examples/web-synth/` に、Node バックエンド・Browser フロントエンド・共有 `"use rt"` DSP モジュールをすべて配置し、実運用フローを一気通貫で実証する。

- `examples/web-synth/tsconfig.json`: `"types": []` 準拠、`@triad/core`・`@triad/std`・`@triad/audio` 参照。
- **共有 / `"use rt"` モジュール**:
  - `shared.ts`: `SynthPreset` 型や `Url`・`Json` ベースの共通シリアライズヘルパ（Node/Browser 共用）。
  - `dsp.ts`（`"use rt"`）: `@triad/std/detmath`（`sin` / `tanh` 等）＋ `@triad/core`（`RingRx` / `RtAudioKernel` / 固定配列等）によるポリ/モノラル波形シンセサイザーとソフトクリッパ。
- **Node サーバー（`server.ts`, `--target=node --mode=app`）**:
  - `export function main(host: HostCaps): Promise<number>` で `@triad/std/node` の `createNodeStd` を初期化し、`Net.serve` でビルド済み Browser App 静的アセット（`index.html`, `boot.js`, `app.js`, `.wasm`, worklet JS）を配信するとともに、`/api/preset` JSON エンドポイントを提供する（`Url.parse`・`Json`・`Fs` 使用）。
- **Browser クライアント（`web-main.ts`, `--target=browser --mode=app`）**:
  - `export async function main(host: HostCaps): Promise<void>` で `createBrowserStd(host)` と `createWebAudio(host)` を初期化。
  - `http.fetch("/api/preset")` → `Json.parse` で初期プリセットを読み込み、`Audio.open` + `RingTx` で `"use rt"` シンセカーネルを駆動する。
- **検証テスト**:
  - `FakeAudio` + `FakeNet` + `detmath` による決定論単体・結合テスト（`triad test --backend=both`）
  - Node サーバー起動 ＋ Playwright `chromium_headless_shell` による実ブラウザ E2E（プリセット取得 → Offline/Live Web Audio Worklet 波形非ゼロ確認 → `Trap` ゼロ → クリーンシャットダウン）。

---

### 7.7 Stage 5B-1 固有の既知の罠と対策

1. **外部 `.ts` パッケージの 1-TU 取り込みとキャッシュ・診断の整合**:
   - `pkg-resolve.ts`・`ts-host.ts`・`test-runner.ts`・`build-common.ts` で外部 `.ts`（`"use owned"` / `"use rt"` を含むワークスペース/`node_modules` パッケージ）の解決規則とキャッシュ入力ファイル収集を一致させる。未収集モジュールがあると、`triad check` は通るのに `build`/`test` の C/Wasm コード生成でシンボル欠落が起きる。
2. **`"types": []` 下への DOM 型 / `node:*` 型の混入防止**:
   - `packages/std/src/browser.d.ts`、`packages/audio/src/web.d.ts`、`HostCaps.audioWorklet` のいずれも DOM lib（`AudioContext`, `AudioWorkletNode`, `Window`, `Request`, `Response`）や `node:http` 型へ依存させない。標準 JS 型（`Uint8Array`, `Promise`, `Record`, `unknown`）と純 TS 構造インターフェースのみを公開し、`pnpm run typecheck` と `tsc --noEmit`（`"types": []`）の両方で検証する。
3. **Browser Worklet 再インポート時の二重 `main()` 起動**:
   - Wasm Worker や `AudioWorkletGlobalScope` 周辺で同一チャンクが再インポートされても副作用が走らないよう、`app.js` は `load`/`start` の export のみに限定し、自動起動を `boot.js` 側へ隔離する。
4. **`OfflineAudioContext` と実 `AudioContext` におけるヘッドレス AudioWorklet 動作差**:
   - ヘッドレス Chromium では実 `AudioContext` が自動再生制限により `suspended` のまま時間進行しない場合がある。`@triad/audio/web` は明示的 `OfflineAudioContext` 注入と `context.resume()` ハンドリングの両方を備え、E2E で決定論的なサンプル生成検証を可能にする。
5. **`Net.serve` 終了ハング（HTTP/1.1 Keep-Alive ソケット）**:
   - Node の `http.Server.close()` だけでは Keep-Alive 接続の終了待ちで `await using server` やテスト終了がハングしうる。Node 実装の `close()` / `[Symbol.asyncDispose]()` では `server.closeAllConnections?.()` を併用して確実に即時終了させる。
6. **`detmath` と strict / rt ルール（`E2004` / `E2007` / C・Wasm 数値一致）**:
   - `fdlibm` 移植では 0 比較の明示化（`E2004`）・整数除算（`E2007`）・`NaN`/`-0`/`±Infinity` の境界挙動を C / Wasm 差動テスト（`triad test --backend=both`）で必ず突合する。
7. **解放 API 統一（5B-D2）の不完全移行**:
   - `RtAudioBox.free`・`RtAudioKernel.free`・`RtAudioKernel.render` の削除は `packages/core`・`type-analysis.ts`・`emit-c-napi.ts`・`build-common.ts`・`wasm-runtime.ts`・`build-browser.ts`・テスト群に跨がる。最初のスライス（5B-1a）で型定義・両バックエンド・Browser Worklet・既存テストを同時に更新し旧 API 残存を根絶する。

---

### 7.8 Stage 5B-1 実装スライスと検証基準

| スライス | スコープ | 主な変更・新規ファイル | 完了条件・検証 |
| --- | --- | --- | --- |
| **Slice 5B-1a** | 解放 API 統一（5B-D2 / §5.1 #5）＋ `HostCaps.audioWorklet` | `packages/core/src/index.ts`, `type-analysis.ts`, `emit-c-napi.ts`, `build-common.ts`, `wasm-runtime.ts`, `build-browser.ts`, 関連既存テスト | `RtAudioBox.free`/`RtAudioKernel.free`/`RtAudioKernel.render` 撤去完了、`using` / `box.dispose()` / `box.render()` が C・Wasm 両系統で動作、`Resource<T>` の `using` 専用維持、`HostCaps.audioWorklet` 型追加 |
| **Slice 5B-1b** | `@triad/std` 5B-1 拡充 ＋ 汎用 1-TU 外部 `.ts` パッケージ取込 | `packages/std/{package.json,src/*}` (`HttpClient`, `Net`, `FakeNet`, `Url`, `@triad/std/node` HTTP 実装, `@triad/std/browser` + `browser.d.ts`, `@triad/std/detmath`), `pkg-resolve.ts`, `ts-host.ts`, `test-runner.ts`, `build-common.ts` | `"use rt"` `detmath` の C/Wasm 差動精度・IEEE-754 境界テストパス、外部 `"use rt"`/`"use owned"` パッケージの汎用 1-TU 取り込みテストパス、`Net.serve`/`HttpClient`/`FakeNet`/`Url` 単体テスト、無改造 `"types": []` `tsc` ゼロエラー |
| **Slice 5B-1c** | Browser `--mode=app` ＋ `packages/audio/`（`@triad/audio`, `@triad/audio/web`, `FakeAudio`） | `build-common.ts`（`validateAppMain`）, `build-node.ts`, `build-browser.ts`, `cli.ts`, `packages/compiler/test/stage3-e.test.ts`, *(新規)* `packages/audio/{package.json,tsconfig.json,src/*}` | `triad build --target=browser --mode=app`（副作用なし `app.js` / `boot.js` / `index.html` / `E2014`）、`FakeAudio` 決定論テスト、Playwright `chromium_headless_shell` での `@triad/audio/web`（`OfflineAudioContext`/`AudioContext`＋COI/非 COI 両環境）検証 |
| **Slice 5B-1d** | 統合リファレンス `examples/web-synth` ＋ 回帰検証 | *(新規)* `examples/web-synth/{tsconfig.json,shared.ts,dsp.ts,server.ts,web-main.ts,test.ts}` | `tsc -p examples/web-synth/tsconfig.json --noEmit`、`triad check`、`triad test --backend=both`、`triad build --target=node --mode=app --release`、`triad build --target=browser --mode=app --release`、実 Node サーバー ＋ Playwright Chromium E2E 全通過 |

### 完了時検証コマンド（Stage 5B-1 完了時）
- `pnpm run typecheck`
- `pnpm run typecheck:sample`
- `pnpm exec tsc -p examples/gzlog/tsconfig.json --noEmit`
- `pnpm exec tsc -p examples/web-synth/tsconfig.json --noEmit`
- `pnpm test`（既存全テスト + Stage 5B-1 新規テスト全件パス）
- `examples/web-synth` に対する `triad check` / `triad test --backend=both` / `--target=node --mode=app --release` ＋ `--target=browser --mode=app --release` Playwright E2E 検証

---

## 8. Stage 5C-1 詳細設計（完了: `462aba9` — 確定: 5C-D1–D4）

Stage 5B-2（SDL3 / `@triad/display`）へ進む前に、前身 `szigyr` から残っていた言語仕様の二重性（`§5.1 #6–#7`）を解消し、TriadScript の `strict` / `rt` 仕様を標準 TS と整合した最小形へ確定・実装した（Slice 5C-1a `acb5687`、Slice 5C-1b `462aba9`、全 43 テストファイル / 452 テスト通過）。

### 8.1 グリル確定判断（5C-D1–D4）

1. **5C-D1（`#6`: `strict`/`rt` `Option` の `T | undefined` 一本化と境界 `null` 扱い）**:
   - `StrictType` から `NULL_T` および `option.nullish` を完全撤去し、`Option` 表現を `T | undefined` 一本（`optionT(inner)`）に単純化する。
   - `strict`/`rt` 内の `null` 型・`null` リテラル・`=== null` 等は全面禁止（`E4002` / `E4001` で `undefined` を案内）する。
   - `managed` 層では TS 標準どおり `null` を許容し続け、C FFI ヌルポインタは既存の `Ptr.null<T>()` をそのまま維持する。`managed` から `strict`/`rt` の `T | undefined` 引数へ誤って JS `null` を渡した場合は暗黙変換せず現行どおり厳格に `T003` トラップとする。
2. **5C-D2（`#7`: `taggedUnion` 判別子の曖昧性拒否）**:
   - 全バリアントで一意に値（重複なし）が定まる共通の `readonly` 文字列リテラルプロパティが **ちょうど 1 個** 存在する場合のみ `taggedUnion` として許可する。
   - 候補が 0 個、または **2 個以上（曖昧）** の場合は暗黙の優先順で選ばず、常に `E4002` で拒否する。
3. **5C-D3（`#7`: 判別子リテラル型の範囲）**:
   - 判別子として認めるプロパティ型は **`readonly` 文字列リテラル型（`strLit`）限定**とする（既存の `taggedKind` IR・C/Wasm マーシャラ・SMT・`gendesc` 表現と整合させる）。`Result<T, E>` は組み込み `result`（`kind: "ok" | "err"`）として変更しない。
4. **5C-D4（Stage 5C-1 の実装スコープ）**:
   - スコープは **`#6`（`Option` 一本化）＋ `#7`（`taggedUnion` 任意判別子化）＋ [emit-managed-mutate.ts:697](../packages/compiler/src/emit-managed-mutate.ts#L697) の旧 `"free"` 残滓削除 ＋ 関連ドキュメント同期**の最小構成に限定する。`Result` 未使用診断・回帰ベンチ・先送り言語機能採否・SDL3/`@triad/display` は後続フェーズへ分離する。

---

### 8.2 `#6`: `strict` / `rt` `Option` の `T | undefined` 一本化＋小掃除

- **型表現の単純化（[strict-types.ts:52-178](../packages/compiler/src/strict-types.ts#L52-L178)）**:
  - `StrictType` から `{ readonly k: "null" }`（`NULL_T`）と `option.nullish: "null" | "undefined"` を削除し、`{ readonly k: "option"; readonly inner: StrictType }` のみにする。
  - `optionT(inner: StrictType)` を 1 引数へ単純化し、全呼び出し元の `"undefined"` 引数および `nullish === "null"` 分岐（`canonicalStrictTypeKey`・`formatStrictType`・`sameStrictType`・`substStrictType`・代入互換・`readonly` 検査）を整理する。
- **静的検査・診断（`E4002` / `E4001`）**:
  - [strict-resolve.ts](../packages/compiler/src/strict-resolve.ts)・[strict-body.ts](../packages/compiler/src/strict-body.ts)・[strict-body-state.ts](../packages/compiler/src/strict-body-state.ts)・[ast-type-resolve.ts](../packages/compiler/src/ast-type-resolve.ts)・[gendesc.ts](../packages/compiler/src/gendesc.ts) で、`strict`/`rt` 内の `null` 型注釈（`T | null` や単体 `null`）・`NullKeyword` リテラル・`wrapOpt<null>`・`x === null` 等に対して明快な `E4002` / `E4001` 診断（`undefined` 使用を案内）を出す。
  - `managed` 層での `null` 使用（例: `JSON.parse` 等 JS 境界の `typeof x === "object" && x !== null`）および C FFI の `Ptr.null<T>()` には影響を与えない。
- **IR・コード生成・Wasm/C ランタイム・`mutate`・境界安全**:
  - [ir-lower.ts](../packages/compiler/src/ir-lower.ts)・[emit-c-napi.ts](../packages/compiler/src/emit-c-napi.ts)・[emit-c-wasm.ts](../packages/compiler/src/emit-c-wasm.ts)・[emit-c-types.ts](../packages/compiler/src/emit-c-types.ts)・[emit-c-handles.ts](../packages/compiler/src/emit-c-handles.ts)・[wasm-runtime.ts](../packages/compiler/src/wasm-runtime.ts)・[mutate.ts](../packages/compiler/src/mutate.ts)・[strict-calls.ts](../packages/compiler/src/strict-calls.ts)・[strict-check.ts](../packages/compiler/src/strict-check.ts) から `NULL_T` / `nullish === "null"` の二重分岐を撤去する。
  - `managed` → `strict`/`rt` の N-API / Wasm 境界アンマーシャラで `T | undefined` に JS `null` が渡された場合は現行通り `T003` トラップを維持する。
- **小掃除（[emit-managed-mutate.ts:697](../packages/compiler/src/emit-managed-mutate.ts#L697)）**:
  - `RtAudioBox.free()` 撤去済み（`dd02067`）につき、`pa.name.text === "close" || pa.name.text === "free"` の旧 `"free"` 分岐を削除する。

---

### 8.3 `#7`: `strict` / `rt` `taggedUnion` の任意判別子プロパティ化

- **型表現の一般化（[strict-types.ts:81,181-189](../packages/compiler/src/strict-types.ts#L81-L189)）**:
  - `{ readonly k: "taggedUnion"; readonly discriminant: string; readonly variants: readonly TaggedVariant[] }` へ拡張し、`taggedUnionT(variants, discriminant)` で `discriminant` を保持する。
  - `canonicalStrictTypeKey`・`sameStrictType`・部分絞り込み後の `taggedUnionT` 生成にも必ず `discriminant` を含め、判別子名の異なるユニオン同士を誤って同一型扱いしない。
- **一意判別子の検出規則（[strict-resolve.ts:181-219](../packages/compiler/src/strict-resolve.ts#L181-L219), [gendesc.ts:342-388](../packages/compiler/src/gendesc.ts#L342-L388)）**:
  - バリアントのフィールド群から「全バリアントに存在し、全バリアントで `readonly === true` かつ `type.k === "strLit"` であり、バリアント間でリテラル値が重複しないプロパティ名」を収集する。
  - 候補数が **`1` のときだけ** そのプロパティ名を `discriminant` として採用し、`variants` の各 `tag` へそのリテラル値を格納する。
  - 候補数が **`0`**（有効な判別子なし）または **`2` 以上**（複数候補が競合・曖昧）の場合は `E4002`（`gendesc` では明示エラー）を返す。
  - 組み込み `Result<T, E>`（`{ k: "result" }`）は従来通り `kind: "ok" | "err"` 固定を維持する。
- **型チェック・絞り込み・バックエンド波及**:
  - [strict-body-state.ts:405-423](../packages/compiler/src/strict-body-state.ts#L405-L423): `x.kind === "tag"` 固定を `x[u.discriminant] === "tag"`（`result` 時は `"kind"`）へ一般化し、2 バリアント以上残る `!==` 絞り込みでも元の `u.discriminant` を引き継ぐ。
  - [strict-body.ts](../packages/compiler/src/strict-body.ts)・[strict-context.ts](../packages/compiler/src/strict-context.ts): `switch (x.<discriminant>)`、オブジェクトリテラル生成時の文脈型推論、および `narrowTaggedByKind`（または一般化版 `narrowTaggedByDiscriminant`）を `u.discriminant` ベースへ更新する。
  - [ir-lower.ts](../packages/compiler/src/ir-lower.ts)・[prove-smt.ts](../packages/compiler/src/prove-smt.ts)・[gendesc.ts](../packages/compiler/src/gendesc.ts)・[mutate.ts](../packages/compiler/src/mutate.ts)・[emit-c-core.ts](../packages/compiler/src/emit-c-core.ts)・[emit-c-types.ts](../packages/compiler/src/emit-c-types.ts)・[emit-c-handles.ts](../packages/compiler/src/emit-c-handles.ts)・[emit-c-napi.ts](../packages/compiler/src/emit-c-napi.ts)・[emit-c-wasm.ts](../packages/compiler/src/emit-c-wasm.ts)・[wasm-runtime.ts](../packages/compiler/src/wasm-runtime.ts): バリアント構築・`taggedKind` 読み出し・フィールド走査・`GenDesc`（マーシャリング / `forAll` / `mutate`）・SMT 制約のすべてで `"kind"` 決め打ちを排し `u.discriminant` を参照する。

---

### 8.4 Stage 5C-1 固有の既知の罠と対策

1. **コア 9 ファイルの重複による編集競合**:
   - `#6` と `#7` は `strict-types.ts`・`strict-resolve.ts`・`strict-body.ts`・`strict-body-state.ts`・`gendesc.ts`・`ir-lower.ts`・`mutate.ts`・`emit-c-napi.ts`・`wasm-runtime.ts` の 9 ファイルで密に重複する。並列分割せず **Slice 5C-1a（`#6`＋小掃除）→ Slice 5C-1b（`#7`）** の直列 2 段階で実装し、各段階で全テストを通す。
2. **既存 `T | null` テスト移行時の境界テスト欠落防止**:
   - 既存テストには `Option<OwnedStruct>` / `Vec<I32 | null>` ライフサイクル確認や、C/Wasm 境界への JS `null` 渡し確認が多数含まれる。`T | null` 想定の既存ケースは `T | undefined` テストへ移行しつつ、別テストとして **`strict`/`rt` 内の `null` 型・リテラルが `E4002`/`E4001` になる負例** および **JS 境界からの `null` 渡し → `T003` トラップ** を必ず残す（`owned`/境界異常系カバレッジを下げない）。
3. **部分絞り込み時の `discriminant` 欠落防止**:
   - 3 バリアント以上のユニオン `{ type: "a" } | { type: "b" } | { type: "c" }` で `if (x.type === "a") return; switch (x.type) { ... }` のように絞り込みが残りの 2 バリアントになった際、`taggedUnionT(rest, u.discriminant)` で元の判別子名を保持しないと後続の `switch` やフィールドアクセスが破綻する。
4. **`Result<T, E>` とユーザ定義 `taggedUnion` の混同防止**:
   - `Result`（`k === "result"`）は常に `kind: "ok" | "err"` であり、ユーザが `{ readonly type: "ok" | "err" }` のように定義した `taggedUnion` とは別ルートである。`gendesc`・`prove-smt`・C/Wasm マーシャラで `case "result":` と `case "taggedUnion":` のフィールド名取得を混同しないこと。
5. **モジュール境界（[REFACTOR-PLAN.md §3.2](REFACTOR-PLAN.md#L91-L96)）**:
   - 新規ヘルパ追加時も `packages/compiler/src/*.ts` 間の循環依存ゼロと `emit-managed.ts` / `emit-managed-mutate.ts` / `build-cache.ts` の禁止 import 制約を守る（`emit-c-wasm.test.ts` で継続検査）。

---

### 8.5 Stage 5C-1 実装スライスと検証基準

| スライス | スコープ | 主な変更ファイル | 完了条件・検証 |
| --- | --- | --- | --- |
| **Slice 5C-1a（完了: `acb5687`）** | `#6` `strict`/`rt` `Option` 一本化（`T \| undefined`）＋ `emit-managed-mutate.ts:697` 旧 `"free"` 削除 | `strict-types.ts`, `strict-resolve.ts`, `strict-body.ts`, `strict-body-state.ts`, `ast-type-resolve.ts`, `strict-calls.ts`, `strict-check.ts`, `gendesc.ts`, `ir-lower.ts`, `mutate.ts`, `emit-c-napi.ts`, `emit-c-types.ts`, `emit-c-wasm.ts`, `emit-c-handles.ts`, `wasm-runtime.ts`, `emit-managed-mutate.ts`, 既存テスト移行＋負例/境界 `T003` テスト | `NULL_T` / `StrictType.option.nullish` の完全削除、`strict`/`rt` 内 `null` の `E4002`、JS 境界 `null` → `T003`、`managed` `null` / `Ptr.null` 非破壊、全ワークスペーステストパス |
| **Slice 5C-1b（完了: `462aba9`）** | `#7` `taggedUnion` 任意判別子プロパティ化（`readonly` 文字列リテラル 1 個一意） | `strict-types.ts`, `strict-resolve.ts`, `strict-body.ts`, `strict-body-state.ts`, `strict-context.ts`, `gendesc.ts`, `ir-lower.ts`, `prove-smt.ts`, `mutate.ts`, `emit-c-core.ts`, `emit-c-types.ts`, `emit-c-handles.ts`, `emit-c-napi.ts`, `emit-c-wasm.ts`, `wasm-runtime.ts`, [stage5c-lang-cleanup.test.ts](../packages/compiler/test/stage5c-lang-cleanup.test.ts) | `type`/`tag`/`status`/`kind`/`default` 判別子による宣言・絞り込み・`switch`・C/Wasm 境界・`forAll`・`mutate`・SMT `prove` 全通過、0 個/重複/2 個以上競合時の `E4002`、`Result` との非干渉確認 |

### 完了時検証コマンド（Stage 5C-1 完了時）
- `pnpm run typecheck`
- `pnpm run typecheck:sample`
- `pnpm exec tsc -p packages/audio/tsconfig.json --noEmit`
- `pnpm exec tsc -p examples/gzlog/tsconfig.json --noEmit`
- `pnpm exec tsc -p examples/web-synth/tsconfig.json --noEmit`
- `pnpm test`（43/43 テストファイル・452/452 テスト全件パス、`emit-c-wasm.test.ts` モジュール境界含む）

---

## 9. Stage 5B-2 詳細設計（完了: `ccb3bd9`・5B2-D1–D5）

Stage 5C-1（`462aba9`）で確定した言語仕様と Stage 5B-1（`f9d4b49`）の拡張パッケージ基盤の上に、共有 SDL3 ネイティブバックエンド（`@triad/sdl`）・SDL3 音声出力（`@triad/audio/sdl`）・クロスプラットフォーム 2D 描画/入力（`@triad/display`）・統合リファレンス（`examples/synth-pad`）を構築する。

### 9.1 グリル確定判断（5B2-D1–D5）

1. **5B2-D1（共有 SDL3 ネイティブ基盤 `@triad/sdl` とコンパイラ非依存）**:
   - `packages/sdl`（`@triad/sdl`）に薄い共有 C Node-API アドオン 1 本を集約し、`SDL_INIT_AUDIO` と `SDL_INIT_VIDEO` の独立参照カウント管理（両方 0 になったときのみ `SDL_Quit()`）、[RtAudioBox](../packages/core/src/index.ts#L388-L399) の `boxPtr` / `renderCAddr` を呼び出す RT オーディオコールバック、および 2D ウィンドウ・レンダラ・イベント処理を提供する。
   - `@triad/audio/sdl`（`packages/audio`）と `@triad/display/sdl`（`packages/display`）はこの `@triad/sdl` を薄くラップする。[AGENTS.md §2](../AGENTS.md) に従い、`packages/compiler/src` には SDL3 依存・専用特別扱いを一切持ち込まない。
2. **5B2-D2（埋め込み C ソース・オンデマンドビルド・遅延 `ENOENT` エラー）**:
   - 実ヘッダ `#include <SDL3/SDL.h>` と `#include <node_api.h>` を使う C ソースを TS 定数（`SDL_ADDON_C_SOURCE`）として `@triad/sdl` 内に埋め込み、esbuild 等での単一ファイルバンドル時も外部 `.c` アセット配置を不要にする。
   - アドオンロード順は「明示 `opts.addonPath` → 環境変数 `TRIAD_SDL_ADDON` → 隣接 `triad-sdl.node` → `pkg-config --cflags --libs sdl3` ＋ C コンパイラ（`cc`）によるオンデマンドコンパイル（`0o700`・uid/非シンボリックリンク検証付きコンテンツハッシュキャッシュディレクトリへ原子的配置）」とする。
   - SDL3 ライブラリ・開発ヘッダ・`pkg-config`・`cc`・`node_api.h` のいずれかが欠けていてもモジュール `import` 時には失敗させず、`open()` / `openOutput()` 呼び出し時に構造化エラー `Result.err({ code: "ENOENT", ... })`（非 Linux プラットフォームは `ENOTSUP`）を返す。
3. **5B2-D3（対称 `host: { readonly js: Js }` シグネチャと Wasm/Browser 境界）**:
   - `createSdlAudio(host)` と `createSdlDisplay(host)` は、いずれも [createNodeStd](../packages/std/src/node.d.ts#L21-L24) や [createWebAudio](../packages/audio/src/web.d.ts#L9-L15) と対称な最小権限シグネチャ `host: { readonly js: Js }` を受け取る（`HostCaps` をそのまま渡すことも可能）。
   - Node `--backend=wasm` 下では `RtAudioBox.renderCAddr`（および `boxPtr`）が `0n` になるため、`createSdlAudio(host).openOutput(...)` は `renderCAddr === 0n`（または `boxPtr === 0n`）を検出して `Result.err({ code: "ENOTSUP", ... })` を返す（C バックエンド必須）。
   - `--target=browser` で `@triad/sdl` / `@triad/audio/sdl` / `@triad/display/sdl` を import した場合は、これらが参照する `node:*` 組み込みモジュールにより既存の [build-browser.ts](../packages/compiler/src/build-browser.ts#L700-L755) の `E4009` 検査でそのまま拒否される。
4. **5B2-D4（`packages/display` API と `.d.ts` 型分離）**:
   - `packages/display`（`@triad/display`, `@triad/display/web`, `@triad/display/sdl`）を新設し、コア契約に `Display extends Capability`・`DisplaySurface extends AsyncDisposable`（`clear`, `fillRect`, `strokeRect`, `drawLine`, `drawText`, `blitRgba(pixels: Uint8Array, ...)`, `present`, `pollEvents`, `isOpen`, `close`, `[Symbol.asyncDispose]`）・`DisplayEvent`（`readonly kind` 判別子）・`FakeDisplay`（決定論インメモリテストダブル）を提供する。
   - `"types": []`＋`exactOptionalPropertyTypes: true` 下で赤波線を出さないため、`web.d.ts` は DOM 型（`HTMLCanvasElement`, `CanvasRenderingContext2D` 等）を一切露出せず、`sdl.d.ts` は `node:*` 型を一切露出しない。
5. **5B2-D5（クロスプラットフォーム統合リファレンス `examples/synth-pad`）**:
   - 共有 DSP モジュール `dsp.ts`（`"use owned"` / `"use rt"`、`@triad/std/detmath` + `Ring` + `rtAudioKernel`）および共通アプリ状態/UI ロジック `core.ts` を、`desktop-main.ts`（SDL3: `@triad/std/node` + `@triad/audio/sdl` + `@triad/display/sdl`）と `web-main.ts`（Browser: `@triad/std/browser` + `@triad/audio/web` + `@triad/display/web`）の双方から利用する最小統合アプリ `examples/synth-pad` を構築する。
   - 検証は `FakeDisplay` + `FakeAudio`（`triad test --backend=both`）、SDL3 実ドライバヘッドレス実行（`SDL_VIDEO_DRIVER=dummy` + `SDL_AUDIO_DRIVER=disk`）、および Browser `--mode=app` + Playwright Chromium E2E の 3 系統で通す。

---

### 9.2 `@triad/sdl`・`@triad/audio/sdl`・`@triad/display` 詳細仕様

- **`packages/sdl`（`@triad/sdl`）**:
  - `package.json`: `"exports"."."` は `{ "types": "./src/index.d.ts", "import": "./src/index.ts", "default": "./src/index.ts" }`。
  - `src/index.d.ts`: `SdlError`, `SdlResult<T>`, `SdlLoadOptions`, `SdlAudioHandle`, `SdlWindowHandle`, `SdlRawEvent`, `SdlAddon`, `loadSdl(opts?: SdlLoadOptions): SdlResult<SdlAddon>`, `resetSdlCacheForTest(): void` を公開（`node:*` 型および DOM 型を一切含まない）。
  - `src/addon-c.ts`: `SDL_ADDON_C_SOURCE` に `openAudio` / `resumeAudio` / `pauseAudio` / `closeAudio`（`SDL_OpenAudioDeviceStream` コールバック駆動で `triad_rt_render_fn` を呼出し）および `openWindow` / `clear` / `fillRect` / `strokeRect` / `drawLine` / `drawText` / `blitRgba` / `present` / `pollEvents` / `closeWindow` を実装する。
  - `src/index.ts`: Node 24 ネイティブ型ストリッピング互換の純 ESM 実装（デフォルト解決結果をメモリキャッシュ、`yieldTick` で `setImmediate` を提供）。
- **`@triad/audio/sdl`（[packages/audio](../packages/audio/package.json) 拡張）**:
  - `exports` に `"./sdl": { "types": "./src/sdl.d.ts", "import": "./src/sdl.ts", "default": "./src/sdl.ts" }` を追加する。
  - `createSdlAudio(host: { readonly js: Js }, opts?: SdlAudioOptions): Audio`（`sdl.d.ts` は `node:*` 非露出）。`openOutput` は `normalizeAudioConfig` 検証後、`kernel.renderCAddr === 0n` を検知すると `Result.err({ code: "ENOTSUP", ... })` を返し、C バックエンド時は `kernel.init(initialState)` で `RtAudioBox` を生成して `@triad/sdl` の `openAudio` へ `box`, `box.boxPtr`, `box.renderCAddr` を渡す。
- **`packages/display`（`@triad/display`）**:
  - `exports`: `"."`（`./src/index.ts`）、`"./web"`（`types: "./src/web.d.ts"`, `import`/`default: "./src/web.ts"`）、`"./sdl"`（`types: "./src/sdl.d.ts"`, `import`/`default: "./src/sdl.ts"`）。
  - コア型: `DisplayConfig`, `DisplayColor`, `DisplayEvent`（`readonly kind: "close" | "keyDown" | "keyUp" | "pointerMove" | "pointerDown" | "pointerUp" | "wheel"` の判別付きユニオン）, `DisplaySurface extends AsyncDisposable`, `Display extends Capability`, `FakeDisplay` / `FakeDisplaySurface`。
  - `createWebDisplay(host: { readonly js: Js }, opts?: WebDisplayOptions): Display`（Browser Canvas 2D + `requestAnimationFrame`/DOM イベントキュー + DPR/サイズ管理、`web.d.ts` は DOM 型非露出）。
  - `createSdlDisplay(host: { readonly js: Js }, opts?: SdlDisplayOptions): Display`（`@triad/sdl` 経由のウィンドウ・レンダラ・イベントポーリング、`sdl.d.ts` は `node:*` 型非露出）。

---

### 9.3 必須ランタイム安全不変条件・既知の罠と対策

1. **RT オーディオの Use-After-Free 防止（参照保持・破棄順序・環境終了フック）**:
   - `openAudio` 時に `SDL_OpenAudioDeviceStream` を呼ぶ**前**に `napi_create_reference(env, boxObj, 1, &a->box_ref)` で `RtAudioBox` への強参照を張り、再生中の GC ファイナライズによる [TriadRtBoxBase](../packages/compiler/src/c/triad_napi.h#L898-L948) 解放を遮断する。
   - `closeAudio`・ファイナライザ・クリーンアップ時の破棄（`close_audio_internal`）では、**必ず先に `SDL_DestroyAudioStream(a->stream)` を実行して SDL オーディオスレッドの終了を同期待機（join）してから**、`napi_delete_reference(env, a->box_ref)` および `box.dispose()` を行う。
   - 環境単位で `napi_add_env_cleanup_hook` を登録し、ストリーム未クローズのまま Worker や Node プロセスが終了しても確実にオーディオ停止・ウィンドウ破棄・参照カウント減算・`SDL_Quit()` を完了させる。
2. **ゼロアロケーション RT オーディオコールバック**:
   - SDL3 コールバック `triad_audio_cb` 内では `malloc`/`calloc`/`free`・N-API 呼び出し・ロック待ちを一切行わない。`openAudio` 時に確保済みの固定 `float *scratch` バッファをチャンク単位で事前ゼロクリアし、`render_fn(box_ptr, scratch, samples, chunk)` 実行後に `SDL_PutAudioStreamData` へ渡す。
3. **`present()` の `setImmediate` イベントループ譲歩（`SDL_VIDEO_DRIVER=dummy` 対策）**:
   - `dummy` ドライバや非 VSync 環境では `SDL_RenderPresent` が即座に返るため、メインループがイベントループを占有してタイマ・シグナル・I/O・`close()` Promise 解決が飢餓状態になり得る。SDL 側の `present()` で `setImmediate` によるイベントループ譲歩（`yieldTick`）を挟み、非ブロッキングなループ進行を保証する。
4. **`"types": []`＋`exactOptionalPropertyTypes: true` 互換と `.d.ts` 分離**:
   - `packages/sdl/src/index.d.ts`、`packages/audio/src/sdl.d.ts`、`packages/display/src/{web.d.ts,sdl.d.ts}` はすべて `"types": []` と `exactOptionalPropertyTypes: true` 下で無改造 `tsc --noEmit` が通るよう `node:*` / DOM 型を完全に隔離し、省略可能プロパティへの明示的 `undefined` 代入を避ける。また `packages/sdl/src/*.ts` 等の実行コードは Node 24 型ストリッピング互換構文のみを使う。

---

### 9.4 Stage 5B-2 実装スライスと検証基準

| スライス | スコープ | 主な変更・新規ファイル | 完了条件・検証 |
| --- | --- | --- | --- |
| **Slice 5B2-1（完了: `8959c20`）** | 共有 SDL3 ネイティブ基盤 `packages/sdl`（`@triad/sdl`）構築 | *(新規)* `packages/sdl/{package.json,src/{index.d.ts,addon-c.ts,index.ts}}`, `package.json`, `pnpm-lock.yaml`, [stage5b2-sdl.test.ts](../packages/compiler/test/stage5b2-sdl.test.ts) | オンデマンド `pkg-config`+`cc` ビルドと `0o700` キャッシュ、欠落時 `ENOENT`/非 Linux `ENOTSUP`、独立参照カウント＋`napi_add_env_cleanup_hook`＋UAF 防止破棄順序、2D/Audio/Event 動作（`dummy`/`disk` ドライバ含む）、`"types": []` `index.d.ts` と Node 24 実行確認 |
| **Slice 5B2-2（完了: `ac259ea`）** | `@triad/audio/sdl`（SDL3 音声バックエンド） | `packages/audio/{package.json,src/sdl.d.ts,src/sdl.ts}`, `pnpm-lock.yaml`, [stage5b2-audio-sdl.test.ts](../packages/compiler/test/stage5b2-audio-sdl.test.ts) | `createSdlAudio(host)` の `host: { readonly js: Js }` 契約、Wasm `renderCAddr === 0n` の `ENOTSUP`、Missing SDL3 `ENOENT`、`SDL_AUDIO_DRIVER=disk` での RT 波形出力・`close()`/`dispose()` UAF ゼロ検証 |
| **Slice 5B2-3（完了: `6d334fe`）** | `packages/display`（`@triad/display` / `web` / `sdl`） | *(新規)* `packages/display/{package.json,tsconfig.json,src/{index.ts,web.d.ts,web.ts,sdl.d.ts,sdl.ts}}`, `package.json`, `pnpm-lock.yaml`, [stage5b2-display.test.ts](../packages/compiler/test/stage5b2-display.test.ts) | `Display` / `DisplaySurface` / `DisplayEvent` / `FakeDisplay` 検証、Browser Canvas 2D（`web.d.ts` DOM 非依存）＋ SDL3（`sdl.d.ts` Node 非依存、`SDL_VIDEO_DRIVER=dummy`＋`present()` `setImmediate` 譲歩）両動作確認 |
| **Slice 5B2-4（完了: `ccb3bd9`）** | クロスプラットフォーム統合アプリ `examples/synth-pad` ＋ E2E | *(新規)* `examples/synth-pad/{tsconfig.json,dsp.ts,core.ts,desktop-main.ts,web-main.ts,test.ts}`, `README.md`, [stage5b2-synth-pad.test.ts](../packages/compiler/test/stage5b2-synth-pad.test.ts) | `tsc`（`"types": []`）・`triad check`・`triad test --backend=both`（`FakeDisplay` + `FakeAudio`）・`triad prove --strict`、`SDL_VIDEO_DRIVER=dummy` + `SDL_AUDIO_DRIVER=disk` Node App 実行、Playwright `chromium_headless_shell` Browser App E2E 全通過 |

### 完了時検証コマンド（Stage 5B-2 完了時）
- `pnpm run typecheck`
- `pnpm run typecheck:sample`
- `pnpm exec tsc -p packages/audio/tsconfig.json --noEmit`
- `pnpm exec tsc -p packages/display/tsconfig.json --noEmit`
- `pnpm exec tsc -p examples/gzlog/tsconfig.json --noEmit`
- `pnpm exec tsc -p examples/web-synth/tsconfig.json --noEmit`
- `pnpm exec tsc -p examples/synth-pad/tsconfig.json --noEmit`
- `pnpm test`（既存全テスト＋Stage 5B-2 新規テスト群全件パス）
- `examples/synth-pad` に対する検証:
  - `node packages/compiler/src/cli.ts check examples/synth-pad/desktop-main.ts examples/synth-pad/web-main.ts examples/synth-pad/test.ts`
  - `node packages/compiler/src/cli.ts test --backend=both examples/synth-pad/test.ts`
  - `node packages/compiler/src/cli.ts prove --strict examples/synth-pad/dsp.ts`
  - `SDL_VIDEO_DRIVER=dummy SDL_AUDIO_DRIVER=disk` 環境での `triad build --target=node --mode=app --release` 実行検証（および `--backend=wasm` での `ENOTSUP` 確認）
  - `triad build --target=browser --mode=app --release` ＋ Playwright `chromium_headless_shell` E2E 検証

---

## 10. Stage 5C-2 詳細設計（確定: 5C2-D1–D5）

Stage 5A〜5B-2・5C-1 で構築した `@triad/std` / `@triad/audio` / `@triad/display` および 3 本の実アプリ（`examples/gzlog`, `examples/web-synth`, `examples/synth-pad`）の実績と、[STAGE3-DESIGN.md §4](STAGE3-DESIGN.md#L101-L106)・[ODIN-EVALUATION.md §3.3, §4](ODIN-EVALUATION.md#L109-L176) で先送りしてきた言語機能群の棚卸しに基づき、Stage 5C-2 の実施計画と公式トリアージ（ADR）を確定する。

### 10.1 グリル確定判断（5C2-D1–D5）

1. **`5C2-D1`（2 段構成: 5C-2a → 5C-2b 完了）**:
   - **Stage 5C-2a（ゲート 1 完了）**: 回帰ベンチマーク（`t1`–`t5`, `m`）を独立構成へ移植して C / Wasm / `--release` / Rust の実測ベースラインを取得し、同時に `Result<T, E>` 未使用診断（`E2015`）の実装と、実アプリで未充足需要のない先送り 5 群（＋`Distinct`/`sizeOf`）の公式見送り ADR を確定した。
   - **Stage 5C-2b（ゲート 2 完了・言語コア凍結）**: 実測結果と簡単なコード生成ホットパス最適化（`1a97beb` / `27fb76e`）を踏まえ、`FixedArray<T, N>` / `SmallVec<T, N>` を公式見送り確定として言語コアを凍結し、Stage 5 全工程を完了した。
2. **`5C2-D2`（独立回帰ベンチ `bench/workloads/` とスモーク組み込み）**:
   - 前身 `szigyr` に依存しない自己完結構成として `bench/workloads/` を新設し、`t1`–`t5` + `m` の TriadScript 移植（`.ts`）および参照 Rust 実装（`*_same.rs` / `*_idiom.rs` / `m.rs`）を同梱配置する（`../szigyr` 参照禁止）。
   - `package.json` の `pnpm bench:workloads`（`node bench/workloads/run.ts`）は各タスクを **C dev / C `--release` / Wasm dev / Wasm `--release`** の 4 系統でビルド・計測し、`--release` 側の証明除去数 `provedEliminated` と `rustc` 有無に応じた Rust 比較（`rust-same` / `rust-idiom`）を出力する（チェックサム不一致時は exit 1）。
   - フルスケール計測（`pnpm bench:workloads`）は非 CI としつつ、通常回帰検証のため `pnpm test` へ極小 N チェックサム一致・`tsc -p bench/workloads/tsconfig.json --noEmit`・`checkFiles` ゼロ診断・`provedEliminated > 0`・純小リーフ関数/ヘルパ最適化を検査するスモークテスト（`packages/compiler/test/stage5c2-bench-smoke.test.ts`）を組み込む。
3. **`5C2-D3`（先送り機能の最終トリアージ確定）**:
   - **採用確定（5C-2a 実装: `5a0d6fc`）**: `Result<T, E>` 未使用診断（`E2015`）。
   - **正式見送り確定（5C-2b / Gate 2 判定）**: `FixedArray<T, N>` / `SmallVec<T, N>`。
   - **正式見送り確定（5C-2a ADR・Stage 5 スコープ外）**: 残り 5 群（`OwnedCell<T>`, `managed` 直接コンテナ生成, `SoaVec<T>`, `BitSet<K>`, `GrowArena`）および `ODIN-EVALUATION.md §4` の `Distinct<T, Tag>` / `sizeOf<T>()`。`examples/{gzlog,web-synth,synth-pad}` の実運用コードで不足が確認されず、[AGENTS.md](../AGENTS.md) が定める最小言語コア原則を維持するため、今回をもって言語コアへの追加を見送り凍結する。
4. **`5C2-D4`（`E2015` 未使用 `Result<T, E>` 診断の詳細仕様）**:
   - 診断分類は **P2**（Types, Contracts & Capabilities）、検査対象は **`managed` / `strict` / `rt` 全 3 層**。
   - 破棄される式文（`ExpressionStatement`）、カンマ演算子左辺（`BinaryExpression` の `CommaToken`）、および `for` 文の初期化式・更新式（`ForStatement` の `initializer` / `incrementor`、代入式を除く）において、式型が `@triad/core` の `Result<T, E>`（それを含むユニオン/交差型、ユーザ型エイリアス、ジェネリック制約、および `await` 後の結果を含む）である場合に `E2015` を発火する。
   - 明示的な対処は **`void expr`** または **変数束縛 / `return` 等での利用** のみとし、自動修正（`--fix` / `fixes`）は付与しない。
   - `ArenaMark` はエポックスタックにより未 `rewind` でもメモリ安全性を損なわないため対象外とする。
   - `Promise<Result<T, E>>` を `await` せずに破棄した場合は既存の **`E2002` のみ**を発火し、`E2015` との二重エラーを回避する。
5. **`5C2-D5`（2 段階ゲート運用・完了）**:
   - ゲート 1（Stage 5C-2a）で設計・ADR・`E2015`・`bench/workloads/`・初回ベースライン実測（`76a28b4`）を完了し、ゲート 2（Stage 5C-2b）でコード生成ホットパス最適化（`1a97beb` / `27fb76e`）と最終実測・`FixedArray`/`SmallVec` 公式見送り確定を行って Stage 5 を完了した。

---

### 10.2 `E2015`（`Result<T, E>` 未使用診断）設計

1. **`isResultType` 型述語（[type-analysis.ts](../packages/compiler/src/type-analysis.ts)）**:
   - `createTypeAnalyzer` 内に `makeCachedTypePredicate` ベースの `isResultType` を追加し、`TypeAnalyzer` へ公開する。
   - `isErrorType(type)` および `TypeFlags.Any` には一致させない。
   - `isWrapperType(type)`（型パラメータ・条件型等）は `checker.getBaseConstraintOfType(type)` へ降ろして再帰判定し、`<T extends Result<number, string>>` 等の制約付きジェネリクスも捕捉する。
   - `type.isUnionType() || type.isIntersectionType()` は構成メンバへ `.some(visit)` で再帰し、`Result<T, E> | undefined`・交差型・TS がユニオン展開したユーザ型エイリアス（`type R = Result<number, string>`）を漏れなく検出する。
   - `type.getAliasSymbol()` が `"Result"` かつ `isTopLevelCoreExport(host, aliasSym)` なら `true`。
   - `(type.flags & TypeFlags.Object) !== 0` の展開済みブランチ型（[packages/core/src/index.ts:427-438](../packages/core/src/index.ts#L427-L438) の `{ readonly kind: "ok"; readonly value: T }` / `{ readonly kind: "err"; readonly error: E }` や `Result.ok(...)` / `Result.err(...)` の戻り値型）については、`kind` プロパティのリテラル型が `"ok"`（＋`value` プロパティ存在）または `"err"`（＋`error` プロパティ存在）であり、かつシンボル宣言が `@triad/core`（`isTriadCorePath(d.path)`）に属する場合のみ `true` とする。これにより、ユーザ定義の汎用 `{ readonly kind: "ok"; readonly value: number } | { readonly kind: "err"; readonly error: string }` 等への誤検出を防ぐ。
2. **オーバーレイ検査統合（[overlay.ts](../packages/compiler/src/overlay.ts)）**:
   - 既存の `promiseChecks` 収集箇所（[overlay.ts:725-846](../packages/compiler/src/overlay.ts#L725-L846): `ExpressionStatement`、カンマ左辺、`ForStatement` `initializer`/`incrementor`、`!nextInType && !isAssignmentExpr(...)`、[`unwrapTrailingExpr`](../packages/compiler/src/ast-utils.ts#L457-L471) 適用済み）は `managed` / `strict` / `rt` の全 3 層で動作する。
   - 検査ループ（[overlay.ts:1183-1191](../packages/compiler/src/overlay.ts#L1183-L1191)）で `if (ta.isPromiseType(t))`（`E2002`）に続けて **`else if (ta.isResultType(t))`** を評価し、`emitNode("E2015", n, "Unused Result<T, E> value; handle it, return it, or discard explicitly with 'void expr'", { kind: "unused-result" })` を発火する。
   - `else if` 構造により `Promise<Result<T, E>>` 未 `await` 時は `E2002` のみが発火し、`await asyncResult()` 黙殺時は `AwaitExpression` の結果型 `Result<T, E>` に対して `E2015` が発火、`void expr;` は型が `undefined` のため正常通過する。`fixes` は付与しない。
3. **診断解説と境界維持（[explain.ts](../packages/compiler/src/explain.ts)）**:
   - P2 群（[explain.ts:85-174](../packages/compiler/src/explain.ts#L85-L174)）へ `"E2015"`（`Unused Result<T, E> value`）を追加し、`triad explain E2015` で「変数束縛・`kind` 分岐検査・`return`・明示的 `void expr` のいずれかを採り、自動修正は行わない」旨を案内する。
   - [REFACTOR-PLAN.md §3.2](REFACTOR-PLAN.md#L91-L96) のモジュール境界（循環依存ゼロ・`emit-managed.ts`/`build-cache.ts` 禁止 import 制約）は一切変更しない。

---

### 10.3 先送り機能 7 群の正式トリアージ ADR

[STAGE3-DESIGN.md §4](STAGE3-DESIGN.md#L101-L106)・[ODIN-EVALUATION.md §3.3, §4](ODIN-EVALUATION.md#L109-L176)・本設計 §3 で保留していた 7 群（および Tier 2 付帯の `Distinct<T, Tag>` / `sizeOf<T>()`）について、Stage 5 実アプリ 3 本（[examples/gzlog](../examples/gzlog/core.ts), [examples/web-synth](../examples/web-synth/web-main.ts), [examples/synth-pad](../examples/synth-pad/core.ts)）の実需調査と [AGENTS.md](../AGENTS.md) の設計原則に照らし、以下の通りトリアージを確定する。

| # | 機能群 | ゲート 1 判定 | 根拠（`examples/{gzlog,web-synth,synth-pad}` 実証実績と設計原則） |
| --- | --- | --- | --- |
| 1 | **`Result<T, E>` 未使用診断**（`@(require_results)`） | **採用（`E2015`・5C-2a 実装）** | `gzlog`（`Fs`/`Json`/`gzipCompress`）・`web-synth`（`HttpClient`/`Net`/`Url`/`Json`/`Audio`）・`synth-pad`（`Display`/`Audio`/引数検証）の全層でエラー処理が `Result` 一本であり、`throw` 禁止（`E1007`）下で黙殺防止の費用対効果が極めて高い（`type-analysis.ts`＋`overlay.ts` 最小変更で全層カバー）。 |
| 2 | **`FixedArray<T, N>` / `SmallVec<T, N>`** | **正式見送り確定（Gate 2 / Stage 5C-2b 完了・Stage 5 スコープ外）** | 上記 3 アプリは既存 `Vec`/`Slice`/`OwnedStruct` で破綻なく実装できた。さらに `27fb76e` の最適化後の実測で Wasm `alloc_small` が **`56.00 ns`**（dev `70.00 ns`・線形スケーリング）、C `--release` が `17.00 ns`（`push_grow` `0.85 ns` で Rust 同等）、マクロワークロード `t1`–`t5` が C `--release` **`0.92x`–`1.43x`** / Wasm `--release` **`1.00x`–`1.24x`**（対 `rust-same`、`t1`/`t2`/`t3`/`t4` で `rust-idiom` を上回る）に達したため、`isOwnedStrictType` 分割・`managed` `Slice` 親種別一般化・Wasm スタック保護等のコンパイラ大改修を負わず、既存コンテナで完結させて言語コアを凍結する。 |
| 3 | **`OwnedCell<T>`** | **正式見送り確定（Stage 5 スコープ外）** | [web-synth/dsp.ts](../examples/web-synth/dsp.ts#L33-L128) と [synth-pad/dsp.ts](../examples/synth-pad/dsp.ts#L44-L142) では `managed` ↔ `"use rt"` 間の可変状態共有を `OwnedStruct`＋`Mut<OwnedStruct>`＋`Ring` で簡潔に書けており、`managed` 内の可変状態も標準 TS オブジェクトで完結しているため未充足需要がない。 |
| 4 | **`managed` 直接コンテナ生成**（`Vec.create` 等） | **正式見送り確定（Stage 5 スコープ外）** | [gzlog/zlib.ts](../examples/gzlog/zlib.ts#L172-L175)（`allocByteVec`）・[web-synth/dsp.ts](../examples/web-synth/dsp.ts#L110-L129)（`createSynthBundle`）・[synth-pad/dsp.ts](../examples/synth-pad/dsp.ts#L115-L142)（`allocRgbaBuffer`/`createSynthPadBundle`）の通り、薄い `"use owned"` ヘルパ＋`toBytes()`/`copyFromBytes()`/`extendFromBytes()` で実用上完全に自然である。`managed` 直接生成を許すと 3 層境界と最小コア方針（[AGENTS.md §1–2](../AGENTS.md)）が崩れる。 |
| 5 | **`SoaVec<T>` / `SoaSlice<T>`** | **正式見送り確定（Stage 5 スコープ外）** | `gzlog`（バイト列走査）・`web-synth`・`synth-pad`（RGBA `Vec<u8>`＋DSP）のいずれでも列指向専用構文の必要性が現れず、必要時は `OwnedStruct` へ個別 `Vec`/`Slice` を並べる手動 SoA で十分対応可能。列別借用・IR・C/N-API/Wasm 全層変更の複雑性を抱え込まない。 |
| 6 | **`BitSet<K extends string>`** | **正式見送り確定（Stage 5 スコープ外）** | 3 アプリのフラグ・状態表現は `u8`/`u32`/`u64` ビット演算および `boolean`/文字列リテラル判別子で不足なく書けており、コンパイラ内蔵型を追加する実需がない（可変長ビット集合は将来必要になった場合も `@triad/std` 等の純ライブラリで実装可能）。 |
| 7 | **`GrowArena`** | **正式見送り確定（Stage 5 スコープ外）** | [gzlog/zlib.ts](../examples/gzlog/zlib.ts#L327-L341) のような可変長出力には `Vec<u8>`（`extendFromSlice`）、一時固定バッファには固定 `Arena`（`mark`/`rewind`・`capacity`/`used`）で十分対応できている。非 RT 専用（`E4004`）の自動拡張アリーナを別系統で増やす価値がない。 |
| 8 | **（Tier 2 付帯）`Distinct<T, Tag>` / `sizeOf<T>()`** | **正式見送り確定（Stage 5 スコープ外）** | 3 アプリで専用ブランド数値型の不足はなく、ハンドル区別は既に `Handle<T>`/`ArenaBuf<T>`/`Resource<T>` が担う（`Distinct` は TS 上の算術で `number` へ広がる煩雑さも伴う）。`sizeOf<T>()` も C/Wasm ABI 差の言語露出を避けるため見送り、`Arena` 要素単位 `alloc` と C FFI 用 `Ptr.sizeOf<CType<...>>()` に留める。 |

---

### 10.4 回帰ベンチマーク（`bench/workloads/`）設計とベースライン実測枠

1. **ディレクトリ構成と実行形態（`szigyr` 非依存）**:
   - `bench/workloads/tsconfig.json`: `examples/synth-pad/tsconfig.json` と同等の `"types": []`, `"strict": true`, `"exactOptionalPropertyTypes": true`, `"noUncheckedIndexedAccess": true`, `"allowImportingTsExtensions": true`, `"noEmit": true` で全 `.ts` ワークロードの無改造 `tsc` 互換を検査する。
   - `bench/workloads/t1`–`t5`（`t*.ts`, `t*_same.rs`, `t*_idiom.rs`）および `bench/workloads/m`（`m.ts`, `m.rs`）:
     - **`t1`**: トークナイザ（既定 `N = 16,000,000` B、期待チェックサム `1282472460`）
     - **`t2`**: 単語頻度集計・オープンアドレス FNV-1a テーブル（既定 `N = 4,000,000` 語、期待チェックサム `4274193343`）
     - **`t3`**: 非平衡二分探索木・反復構築探索（既定 `N = 800,000` キー、期待チェックサム `2574783783`）
     - **`t4`**: 計数レイアウトによるグルーピング（既定 `N = 8,000,000` ペア、期待チェックサム `2207450853`）
     - **`t5`**: 安定マージ＋イベントシミュレーション（既定 `N = 4,000,000` x 2、期待チェックサム `3321175533`）
     - **`m`**: 確保・境界マイクロベンチ（`alloc_small` `1,000,000`, `push_grow` `20,000,000`, `call_scalar` `2,000,000`, `call_slice_small` `1,000,000`, `call_slice_large` `200` ＋ Wasm `alloc_small` スケーリング `10,000` / `20,000` / `40,000` / `1,000,000` ＋ スモーク引数 `smoke`）
   - `bench/workloads/run.ts`（`pnpm bench:workloads` / 開発用 `--quick`）: `buildProject`（`target: "node"`, `mode: "app"`）で 4 系統（C dev / C `--release` / Wasm dev / Wasm `--release`）をビルド・実行し、`provedEliminated` と `rustc`（導入時のみ `*_same.rs` / `*_idiom.rs`）比較を収集し、チェックサム不一致時は exit 1 とする。
   - `packages/compiler/test/stage5c2-bench-smoke.test.ts`（`pnpm test` 組み込み）: `tsc`・`checkFiles`・極小 N 入力での C dev / C `--release`（`t1`–`t5` すべて `provedEliminated > 0`）/ Wasm dev の実行＆チェックサム一致を検証する。

2. **最終実測結果（`master` `27fb76e`・`pnpm bench:workloads` 実測記録）**:
   - **計測環境**: コミット `27fb76e`（`1a97beb`＋`27fb76e` 最適化適用後） / 計測日 `2026-11-30` / OS `Linux 7.3.6-3-cachyos x86_64` / CPU `AMD Ryzen 9 5900X 12-Core Processor` (24 logical CPUs) / Node `v26.13.1` / `rustc 1.99.1 (58cf8f9c3 2026-10-13)` (`-C opt-level=3`) / `cc (GCC) 16.2.1 20261122` (`-O2`) / `clang version 23.1.5` (`-O2` dev / `-O3` `--release`)
   - **実行結果**: `pnpm bench:workloads` 終了コード `0`（全チェックサム一致・全セル出力そのまま転記、初回 `76a28b4` との差分は [bench/workloads/README.md](../bench/workloads/README.md)）。

Workloads（`min best_ms` over `3` runs）:

| Task | checksum | triad C dev | triad C release | triad Wasm dev | triad Wasm release | provedEliminated | rust-same | rust-idiom |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| t1 tokenizer (16,000,000 B) | 1282472460 | 78.0 ms (1.16x) | 75.0 ms (1.12x) | 78.0 ms (1.16x) | 72.0 ms (1.07x) | 148 | 67.1 ms | 77.3 ms (1.15x) |
| t2 word frequency (4,000,000 words) | 4274193343 | 85.0 ms (1.37x) | 71.0 ms (1.15x) | 79.0 ms (1.28x) | 77.0 ms (1.24x) | 105 | 61.9 ms | 148.7 ms (2.40x) |
| t3 binary search tree (800,000 keys) | 2574783783 | 167.0 ms (0.97x) | 159.0 ms (0.92x) | 172.0 ms (1.00x) | 172.0 ms (1.00x) | 54 | 172.2 ms | 235.4 ms (1.37x) |
| t4 grouping (8,000,000 pairs) | 2207450853 | 39.0 ms (1.36x) | 41.0 ms (1.43x) | 35.0 ms (1.22x) | 35.0 ms (1.22x) | 93 | 28.6 ms | 76.8 ms (2.69x) |
| t5 event merge (2 x 4,000,000 events) | 3321175533 | 68.0 ms (1.05x) | 68.0 ms (1.05x) | 80.0 ms (1.23x) | 74.0 ms (1.14x) | 61 | 64.8 ms | 68.8 ms (1.06x) |

Allocation and boundary（`m`; `provedEliminated=31`）:

| Measurement | n | triad C dev | triad C release | triad Wasm dev | triad Wasm release | Rust |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| alloc_small | 1000000 | 20.00 ns (20 ms) | 17.00 ns (17 ms) | 70.00 ns (70 ms) | 56.00 ns (56 ms) | 7.29 ns (7.286 ms) |
| push_grow | 20000000 | 0.85 ns (17 ms) | 0.85 ns (17 ms) | 3.80 ns (76 ms) | 3.75 ns (75 ms) | 0.85 ns (16.987 ms) |
| call_scalar | 2000000 | 57.50 ns (115 ms) | 56.50 ns (113 ms) | 134.0 ns (268 ms) | 123.5 ns (247 ms) | n/a |
| call_slice_small | 1000000 | 183.0 ns (183 ms) | 192.0 ns (192 ms) | 273.0 ns (273 ms) | 279.0 ns (279 ms) | 2.56 ns (2.563 ms) |
| call_slice_large | 200 | 0.00 ns (0 ms) | 0.00 ns (0 ms) | 0.00 ns (0 ms) | 0.00 ns (0 ms) | 3.06 ns (0.001 ms) |

Wasm `alloc_small` scaling:

| Count (N) | Wasm dev total_ms | Wasm dev per_op_ns | vs first | Wasm rel total_ms | Wasm rel per_op_ns | chk |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 10000 | 1 | 100.0 ns | 1.00x | 1 | 100.0 ns | 801120000 |
| 20000 | 3 | 150.0 ns | 3.00x | 2 | 100.0 ns | 3202240000 |
| 40000 | 4 | 100.0 ns | 4.00x | 3 | 75.00 ns | 4214545408 |
| 1000000 | 70 | 70.00 ns | 70.00x | 56 | 56.00 ns | 2882894848 |

- **ゲート 2（`FixedArray`/`SmallVec` 採否 → 正式見送り・Stage 5 完了結論）**:
  - ホットパス最適化（`1a97beb` / `27fb76e`: `Slice.{get,set}`・`Vec.{push,tryPush,pop}` の `inline` 化＋`reserve` `TRIAD_NOINLINE`＋`TRIAD_UNLIKELY`、純小非公開リーフ関数のスタックチェック省略 `inline` 化、Wasm `--release` `-O3`）により、Wasm `alloc_small` は初回 `130.0 ns` → **`56.00 ns`**（dev `70.00 ns`・`szigyr` Stage 1 の `1,661 ns` 比約 30 倍改善）へ縮み、`N = 10,000`（`1 ms`）から `1,000,000`（`56 ms`）まで線形スケーリングしている。
  - C `--release` は `alloc_small` **`17.00 ns`**、`push_grow` **`0.85 ns`**（Rust `0.85 ns` と完全同等）、マクロワークロード `t1`–`t5` でも C `--release` **`0.92x`–`1.43x`**、Wasm `--release` **`1.00x`–`1.24x`**（対 `rust-same`、`t1`/`t2`/`t3`/`t4` で `rust-idiom` を上回り `provedEliminated` `54`–`148`）に達した（なお GCC `-O3` は `t4` で `41 ms -> 51 ms` の退行を生むため C `--release` は `-O2` を維持し、アブレーションで悪化した `noinline cold` `triad_set_trap` / `ctx` `restrict` / Wasm `triad_heap_end` キャッシュは不採用とした）。
  - 以上より、ゲート 2 の **`FixedArray<T, N>` / `SmallVec<T, N>` は正式見送り確定（言語コア凍結）** とし、Stage 5 全工程を完了する。

---

### 10.5 Stage 5C-2 スライス・最終検証基準（完了）

| スライス | スコープ | 主な変更・新規ファイル | 完了条件・検証 |
| --- | --- | --- | --- |
| **Slice 5C2-1（完了: `5a0d6fc`）** | `E2015`（`Result<T, E>` 未使用診断）の実装と回帰検証 | [type-analysis.ts](../packages/compiler/src/type-analysis.ts), [overlay.ts](../packages/compiler/src/overlay.ts), [explain.ts](../packages/compiler/src/explain.ts), [stage5c2-unused-result.test.ts](../packages/compiler/test/stage5c2-unused-result.test.ts) | `managed`/`strict`/`rt` 全層での未使用 `Result` 検出（`fixes` なし）、`void expr`/束縛/`return` 許可、`ArenaMark` 除外、`Promise<Result>` 未 `await` 時 `E2002` のみ発火、ユーザ独自 `{ kind: "ok" \| "err" }` 非誤検知、`triad explain E2015` |
| **Slice 5C2-2（完了: `76a28b4`）** | 独立回帰ベンチ `bench/workloads/` 移植 ＋ `pnpm bench:workloads` ＋ スモークテスト | `bench/workloads/`（[README.md](../bench/workloads/README.md), [run.ts](../bench/workloads/run.ts), `tsconfig.json`, `t1`–`t5`, `m`）, [package.json](../package.json), [stage5c2-bench-smoke.test.ts](../packages/compiler/test/stage5c2-bench-smoke.test.ts) | `tsc -p bench/workloads/tsconfig.json --noEmit` 通過、`checkFiles` ゼロ診断、`pnpm test` 内極小 N スモーク＋フルスケール `t1`–`t5` チェックサム一致 |
| **Gate 1 ベースライン・テスト安定化（完了: `c663388` / `218314f`）** | Stage 5C-2a 詳細設計・見送り ADR・`76a28b4` 初回実測記録＋並列テスト競合修正 | [STAGE5-DESIGN.md](STAGE5-DESIGN.md), [DESIGN-v0.md](DESIGN-v0.md), [ODIN-EVALUATION.md](ODIN-EVALUATION.md), [stage4-c.test.ts](../packages/compiler/test/stage4-c.test.ts), [stage5b2-sdl.test.ts](../packages/compiler/test/stage5b2-sdl.test.ts), [tsconfig.json](../tsconfig.json) | 全 8 プロジェクト `tsc --noEmit` exit 0（`bench/workloads/run.ts` 含む）・`pnpm test` 全通過 |
| **Stage 5C-2b 最適化・コア凍結（完了: `1a97beb` / `27fb76e`）** | `Slice`/`Vec` ホットパス最適化・純小リーフ関数インライン化・Wasm `--release` `-O3`・`FixedArray`/`SmallVec` 正式見送り確定 | [triad_core.h](../packages/compiler/src/c/triad_core.h), [emit-c-types.ts](../packages/compiler/src/emit-c-types.ts), [emit-c-core.ts](../packages/compiler/src/emit-c-core.ts), [native.ts](../packages/compiler/src/native.ts), [wasm-build.ts](../packages/compiler/src/wasm-build.ts), [build-node.ts](../packages/compiler/src/build-node.ts), [build-common.ts](../packages/compiler/src/build-common.ts), [stage5c2-bench-smoke.test.ts](../packages/compiler/test/stage5c2-bench-smoke.test.ts) | `-Wall -Wextra -Werror` 準拠・`triad_current_sp()`/`cfn` 維持・全 49 ファイル 491 テスト全通過、`27fb76e` `pnpm bench:workloads` 全チェックサム一致、Stage 5 全完了・言語コア凍結 |

### 完了時検証コマンド（Stage 5 完了時）
- `pnpm run typecheck`
- `pnpm run typecheck:sample`
- `pnpm exec tsc -p packages/audio/tsconfig.json --noEmit`
- `pnpm exec tsc -p packages/display/tsconfig.json --noEmit`
- `pnpm exec tsc -p examples/gzlog/tsconfig.json --noEmit`
- `pnpm exec tsc -p examples/web-synth/tsconfig.json --noEmit`
- `pnpm exec tsc -p examples/synth-pad/tsconfig.json --noEmit`
- `pnpm exec tsc -p bench/workloads/tsconfig.json --noEmit`
- `pnpm test`（全 49 ファイル・491 テスト全件パス）
- `pnpm bench:workloads`（4 系統 C/Wasm/dev/`--release`＋`provedEliminated`＋Rust 比較ベースライン取得）
