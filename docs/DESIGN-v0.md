# TriadScript 設計書 v0

作成日: 2026-11-25

---

## 1. 前身 `szigyr`（v1）の棚卸しと振り返り

`szigyr` は 8 日間・348 コミットで言語設計〜C/Wasm/Browser AudioWorklet〜`mutate`〜SMT `prove`〜実アプリ 5 本まで到達した。しかし段階 6 完了（2026-11-21）以降、設計の歪みと方向性の拡散が顕著になった。

### 定量的な現状（棚卸し時点）

| 指標 | 実測値 | 示唆する課題 |
| --- | --- | --- |
| コード規模 | `packages/` 51,675 行（コンパイラ 24,269 行） | `prove.ts` (3,374 行)・`expr.ts` (2,605 行)・`emit-c.ts` (2,327 行)・`checker.ts` (1,865 行)・`emit.ts` (1,409 行) に肥大 |
| 仕様サイズ | `SPEC.md` 27,860 B（上限 28,000 B 直前）+ `STDLIB.md` 24,667 B | 24 以上のレコード型と 12 権限・10 Fake を仕様とコンパイラに内蔵した結果、飽和 |
| TS 事前学習との摩擦 | `probe-ts` 31 本中 `9/31` 受理（`D181` で根拠なし/不整合の禁止 20+ 件） | 固定レイアウト都合の狭さを `managed` にまで強制し、モグラ叩き解禁と撤回が連鎖 |
| 確保性能のねじれ | `alloc_small` C 1,576 ns vs Rust 7.8 ns（`D187` 以前） | JS バッキング `Vec` 前提を途中からネイティブ確保へ 5 段階移植する二重構造化（`D188`） |
| コンパイラ内部結合 | 型付き IR 不在、生 AST + グローバル `WeakMap` 群 | C 生成・Wasm・`mutate`・`prove` が各々 `tsgo` AST を再走査し、`SIGKILL` ハックも残存 |

### 根本原因の整理

1. **原則の層別分離不足**: `strict`/`rt` の制約から作った自作型検査器を `managed` にも適用し、`managed` で不要な禁止（`undefined`/`?`・幅部分型・`class extends` 等）と JS 意味論改変（`indexOf -> null`・`charCodeAt -> T002`・`JSON.parse -> Result`）が混在した。
2. **段階 6 以降の 3 方向同時拡散**: 「アプリ基盤（`Fs`/`Net`/`Proc`/`Display`）」「TS 受理拡大」「ネイティブ確保最適化」が同時に走った。
3. **3 バックエンド完全一致のコスト**: `strict`/`rt` を JS 上でも完全再現するため、`collections.ts`（797 行）と `emit.ts` の二重ランタイム・二重表現を抱え込んだ。

---

## 2. 基本理念とメタ原則

> **TriadScript の目標**: TypeScript の巨大な事前学習資産と成熟エコシステム（npm・C）に乗りながら、AI が書いたコードの**信頼性（健全性・権限・契約・変異/性質テスト・証明）**を担保し、言語制約による**速度・表現力の天井をなくす**。

### メタ原則（今回遡及して適用する選別基準）

- **綺麗な孤立設計より学習量の暴力＋エコシステム**: TS の安全な構文・型推論・ツール群を再発明せず流用する。
- **「より良い設計へ導く制約」は許容する**: AI に多少の書き直しを強いても、バグを防ぎデータ指向・明示的境界へ誘導する制約は維持する（例: `any`/`as`/`!` 禁止、暗黙 truthiness 禁止、`throw` 禁止＋`Result`、`strict` での `Native & Copy` 平坦レイアウト）。
- **根拠なき禁止と意味のすり替えは排除する**: 同じ名前の TS 機能が別挙動になる罠（`indexOf -> null` 等）や、`managed` に根拠のない構文制限は置かない。

---

## 3. 3 層構造（The Triad）と標準 `tsc` 完全互換

全ファイルを **`.ts`** に統一し、無改造の標準 `tsc --noEmit` / VS Code で**赤波線ゼロ**を厳守する。

| 層 | 指定方法 | 主用途 | 型検査 | メモリモデル | 出力・実行 |
| --- | --- | --- | --- | --- | --- |
| **`managed`** | 既定（指示子なし） | アプリ本体・UI・I/O・npm 連携・`test(...)` | `tsgo` `Checker` + オーバーレイ | JS GC（リソースは `using`/`await using`） | 型除去 JS（Node / Browser） |
| **`strict`** | `"use owned"` | ホットパス・データ構造・C FFI | 専用検査器 → **型付き IR** | 純ネイティブ確保 + スコープ終端平坦 Drop | **C (Node-API / 単独ネイティブ `--target=native`) / Wasm** のみ |
| **`rt`** | `"use rt"` | 音声コールバック・ロックフリー処理 | 同上（確保/Drop/権限/再帰を禁止） | 確保なし（借用 `Ref`/`Mut` のみ） | **C (Node-API / 単独ネイティブ `--target=native`) / Wasm**（SMT でトラップゼロ証明） |

### `managed` オーバーレイ規則（TS に対する禁止・追加のみ）

TS の意味論（`?`、`undefined`、`indexOf === -1`、構造的部分型、`class extends`、`noUncheckedIndexedAccess` による `T | undefined`、`exactOptionalPropertyTypes` による厳密な省略可能プロパティ）はそのまま維持し、`tsconfig.json` で `strict: true`（各サブフラグ無効化なし）・`noUncheckedIndexedAccess: true`・`exactOptionalPropertyTypes: true`・`"types": []` を必須（`E7003`）とした上で、以下のみ禁止・強制する。

- **健全性**: `any`（明示・暗黙推論・外部 `.d.ts` 流入とも `E1004`、`unknown` 境界での明示隔離と絞り込み、および動的 JS/npm 境界の `Js` 権限での封じ込めを要求。ローカル `any` の重複抑止は直接のローカルシンボル定義スパン判定を用い、汎用 AST 型評価器は持たない。非宣言分割代入・`for..of` 分割代入は要素分解せず右辺/要素型全体の外部 `any` を一律禁止）、`as` / `<T>`（`E1005`、`as const` のみ許可）、`!` 非 null / 確定代入表明（`E1006`）、`throw`/`try`/`catch`/`finally`（`E1007` → `Result<T, E>` を使用）、未 `await` の `Promise` 文（`E2002`）、可変配列・可変タプルの共変代入/引数/返り値/`override`/`implements`・直接の `Map`/`Set`/`Promise` 型引数・`OwnedStruct readonly` 剥奪（`E2005`、ジェネリック型制約への誤爆検査、サブクラス `.forEach`/`.then` 逆推論、オブジェクト拡散上書き分解、非対称 setter、`yield*` 追跡は行わない。非宣言分割代入および `new Map`/`new Set`/`Promise.resolve` は型レベル `findMutableVarianceViolation` へ統一し、フレッシュ配列を広げる場合は明示型引数を要求）、`ensures` 述語と返り値型の不一致（`E2006`）。
- **曖昧さの排除**: `var`（`E1001`）、`==`/`!=`（`E1002`）、暗黙の truthiness（`if (n)` 等は `E2004` → 明示比較を強制）。
- **契約・テスト**: `requires` / `ensures` / `invariant` の配置・純粋性（`E6001`/`E6002`）とトップレベル `test(...)` 配置（`E6003`）。
- **効果と大域状態の境界**: トップレベル `let` / `var` / `using` および `Capability` を保持するトップレベル `const` 束縛（`E5002`）、ambient / 非決定グローバル（`console`, `fetch`, `Date`, `Math.random`, `JSON.parse`, `process`, `globalThis`, `eval`, `Function` 等は `E5001`）。`Math` / `JSON` および `@kw4r3n/triad-core` 名前空間は直接メンバーアクセス（`Math.floor`, `JSON.stringify`, `core.requires(...)` 等）と素の宣言分割代入（`const { floor } = Math` 等）のレシーバ位置のみ許可し、裸のファーストクラス値参照は一律禁止する（`E5001` / `E6001` / `E6003`）。非サンドボックス境界として、`E5003` は静的 `import`/`export`・リテラル `import("@kw4r3n/triad-core/internal")`・直接リテラル `__triad*` マーカー偽造の禁止に留め、リフレクション・計算キー・`fn.constructor`・バレル別名迂回の敵対的追跡は行わない（詳細は [REFACTOR-PLAN.md](REFACTOR-PLAN.md)）。`tsconfig.json` の `"types": []` と組み合わせる。
- **シンボル照会（`triad query`）**: 宣言メタデータ・層（`layer`、クラスメソッドは常に `managed`）・`Capability`（継承チェーン上の名前付き権限を保持）・決定性（`deterministic` は `strict`/`rt` 層関数専用で、`managed` には付与しない）を返却し、クロスファイルの関数本体クロールは行わない。

### 標準 `tsc` 赤波線ゼロを実現する記法ルール

1. **整数・浮動小数型**: `i8..usize`, `f32`, `f64` は TS 上では `number` 型エイリアス、`i64`/`u64` は TS 上では `bigint` 型エイリアス（リテラル `1n`）。`strict`/`rt` 検査器内では厳密にビット幅・符号を区別し、暗黙混在を拒否する。飽和キャスト `satI8`..`satI64`・`satU8`..`satU64`・`satUsize` も `@kw4r3n/triad-core` が提供する。
2. **C FFI 宣言**: `declare module "c:..."` およびローカル／パッケージ同梱シム向けの `declare module "c:local:<header>[:<source>[:<pkg1,pkg2>]]"` はモジュール本体の `.ts` に直書きせず、標準のアンビエント型定義ファイル **`*.c.d.ts`** に分離する（`cdecl`/`headercheck` が検証）。
3. **所有権・コンテナ型・ポインタ補助**: `@kw4r3n/triad-core` が `Ref<T>`, `Mut<T>`, `OwnedStruct<T>`, `Vec<T>`, `Slice<T>`, `Pool<T>`, `Arena`, `Result<T, E>`, `Capability`, 静的 UTF-8 バイト列 `bytes("...")`, および `"use unsafe"` 向け `Ptr.{cstr,ofSlice,ofConstSlice}` を標準 TS 型・関数として提供する。`managed` の `Array<T>` は `noUncheckedIndexedAccess` に従い `arr[i]` が `T | undefined` となる一方、`strict`/`rt` の `Slice<T>`・`Vec<T>` は `T002` 境界トラップ付きの `.get(i)` / `.set(i, v)` を用い、無改造 `tsc --noEmit` でも `T` として扱えるようにする。

---

## 4. ハイブリッド・コンパイラ構造

```
  .ts ファイル群 (+ *.c.d.ts + npm .d.ts)
        │
        ▼
  ┌───────────────────────────────────────────────────────────┐
  │ 1. tsgo API (1モジュールに隔離)                            │
  │    ・構文解析 + 完全な TS 型検査 / 型推論 / npm .d.ts 解決  │
  └───────────────┬───────────────────────────┬───────────────┘
                  │ managed / 全体            │ "use owned" / "use rt" 関数
                  ▼                           ▼
  ┌───────────────────────────┐   ┌───────────────────────────┐
  │ 2a. managed オーバーレイ   │   │ 2b. strict/rt 専用フロント │
  │ ・E1xxx/E2004/E5xxx 検査  │   │ ・厳密数値幅 / 所有権・借用 │
  │ ・汎用 Capability 検査     │   │ ・層呼び出し / C FFI 検査  │
  └───────────────┬───────────┘   └───────────────┬───────────┘
                  │                               │
                  ▼                               ▼
  ┌───────────────────────────┐   ┌───────────────────────────┐
  │ 3a. 薄い JS 変換           │   │ 3b. 型付き IR + Drop 挿入 │
  │ ・契約 assert 挿入         │   └───────┬──────┬──────┬─────┘
  │ ・test 除去 / 境界スタブ   │           │      │      │
  │ ・stripTypeScriptTypes    │           ▼      ▼      ▼
  └───────────────┬───────────┘      C (NAPI/native)  Wasm   SMT Prove
                  │                  (単一ビルド mutate 含む)
                  ▼
     Node / Browser (esbuild 等) / 単独ネイティブ実行ファイル (--target=native)
```

- **`strict` / `rt` の JS エミュレーションは廃止**: 実行時・テスト時・`mutate` 時すべて、ネイティブ C（キャッシュ付き高速ビルド）または Wasm で直接動かす。独立オラクルの不在は `ASan + UBSan`、C vs Wasm 比較、契約、`forAll` で補う。
- **LSP / バンドラは委譲**: エディタ体験は標準 `tsgo`/`tsserver`（＋必要に応じて TS Language Service Plugin）、ブラウザ/npm バンドルは `esbuild` 等を利用し、自前 LSP・VS Code 拡張・正規表現バンドラは持たない。

---

## 5. メモリモデル（純ネイティブ＋平坦 Drop）

1. **純ネイティブ確保**: `Vec`・`Pool`・`Arena` は `strict` 内でネイティブヒープ（`malloc`/`realloc`、Wasm は分離フリーリスト）に直接確保する。JS-backed `Vec` や段階的境界コピー移行（v1 `D187–D188`）は不要。
2. **スコープ終端の平坦 Drop**:
   - ムーブされなかった所有変数は、IR ローワリング段階で**通常スコープ終端・上書き・早期 `return`・トラップ巻き戻し**のすべてに決定的な `drop` 命令を自動挿入する。
   - **コンテナ要素は `Native & Copy` 限定**とする（平坦配置・データ指向設計へ AI を誘導し、`t3`/`t4` ベンチでも確認されたキャッシュ効率を得る）。
   - 将来 `Vec<Owned>` 等が真に必要になった場合に再帰 Drop へ拡張できるよう、型付き IR の `drop` 命令は型タグを保持する。
3. **明示的 `using` / `await using` の役割分離**: 自動 Drop に任せると危険・観測可能な**副作用を持つ外部資源**（`AudioStream`、`HttpServer`、C FFI `Resource`）にのみ `using` / `await using` を要求する。
4. **`managed` 境界**: `strict` から `managed` へ返された所有値は不透明ネイティブハンドル（明示 `using` / `.dispose()` による決定的解放＋GC フォールバック回収）として扱い、`Slice` 等へのゼロコピー／明示アクセスを提供する。

---

## 6. 最小権限コアと外部パッケージ分離

コンパイラが特別な意味として内蔵するのは最小核だけに絞り、I/O やメディア API を追加してもコンパイラ本体を変更しない構造にする。

- **コンパイラ内蔵コア**:
  - **汎用 `Capability` マーカー**: `Capability` を継承（または該当プロパティを保持）する型はすべてコンパイラが自動的に能力オブジェクトとして認識し、`"use rt"` への持ち込み（`E4006`）・トップレベル `const` への束縛（`E5002`）・契約/`Pure` からの参照を禁止する。
  - **基盤権限 4 種 + RT プリミティブ**: `Alloc`（ネイティブ確保）、`Ffi`（C 呼び出し）、`Js`（動的 JS / npm 境界）、`Spawn`（isolate 起動）、および RT コールバック登録プリミティブ。
- **標準パッケージ `@kw4r3n/triad-std`（純 TS + `Js` / `Ffi` ラッパ）**:
  - `Fs`, `Net`, `Proc`, `Clock`, `Random`, `Log`, `Url`, `Json`, および各 `Fake*` テスト用実装。
  - サブパス `@kw4r3n/triad-std/native` は単独ネイティブ実行ファイル（`--target=native`）向けに、`rt`/`strict` バイト列・引数ヘルパーと `Ffi` 経由の最小 OS ユーティリティを提供する。
- **任意拡張パッケージ（`@kw4r3n/triad-sdl`, `@kw4r3n/triad-display`, `@kw4r3n/triad-audio` 等）**:
  - SDL3 / Web Canvas / AudioWorklet 等のドメイン固有機能は独立パッケージとして提供する。
  - `@kw4r3n/triad-sdl/native` は `strict`/`rt` 単独ネイティブアプリ向けの SDL3 UI・IME・描画バインディングを提供する。

---

## 7. `szigyr`（v1）資産の移植台帳

| 分類 | `szigyr` 内の資産 | TriadScript（v0）での扱い |
| --- | --- | --- |
| **ほぼそのまま移植** | `packages/std/detmath.szigyr` | TS 互換調整し `@kw4r3n/triad-std`（または `@kw4r3n/triad-math`）へ移植 |
| | `packages/compiler/src/c/sz_wasm_rt.h`（32 ビン分離フリーリスト） | Wasm ランタイム基盤として移植 |
| | `packages/compiler/src/cdecl.ts`, `headercheck.ts`, `native.ts`, `wasm.ts` | C/Wasm ビルド・`*.c.d.ts` `_Static_assert` 検証へ流用 |
| | `packages/compiler/src/smt.ts`, `explain.ts`, `diagnostics.ts` | ソルバアダプタ（Emscripten スタック回避込み）と JSON 診断骨格を移植 |
| | `packages/runtime-js/src/arbitrary.ts`, `isolate*.ts`, `port.ts` | `forAll` 生成・縮小器と Isolate 通信を移植 |
| | `bench/workloads/`, `examples/*` | 回帰ベンチ・移植検証ターゲットとして活用 |
| **型付き IR 上で再設計** | `ownership.ts`, `emit-c.ts`, `prove.ts`, `mutate.ts` | 生 AST + `WeakMap` を廃し、型付き IR ベースで小さく書き直す |
| | `packages/std/src/*` (`Fs`/`Net`/`Proc`/`Fake*`) | コンパイラ内蔵 table を外し、`Capability` ベースの `@kw4r3n/triad-std` へ整理（`szigyr` 非互換・TS 標準イディオムで新規設計） |
| **廃止・委譲** | `checker.ts` / `expr.ts` の `managed` 部、`syntax.ts` の過剰禁止 | `tsgo` `Checker` + 薄いオーバーレイへ置換 |
| | `emit.ts` / `collections.ts` / `num.ts` の `strict`/`rt` JS エミュレーション | バックエンド一本化に伴い廃止 |
| | `lsp.ts`, `editors/vscode/`, `bundle-npm.ts` | `tsserver`/`tsgo` および `esbuild` 等へ委譲し廃止 |

---

## 8. 段階的ロードマップ

- **Stage 0: 技術スパイク（本リポジトリ初期構築）**
  - 4 つの核心リスク（`tsgo` Checker 連携と速度・無改造 `tsc` ゼロエラー両立・汎用 `Capability` オーバーレイ・型付き IR からの純ネイティブ C / Wasm＋決定的 Drop）を最小実装で検証。
- **Stage 1: `managed` ハイブリッド検査器と CLI 基盤**
  - 完全なオーバーレイ検査（`E1xxx`/`E2xxx`/`E5xxx` + `data` / `fixes`）、薄い JS 出力（契約・`test` ランナー）、`--json` / `explain` / `query`。
- **Stage 2: `strict` / `rt` 型付き IR・所有権・C/Wasm バックエンド**（詳細設計: [STAGE2-DESIGN.md](STAGE2-DESIGN.md)）
  - 全数値型（`i64`/`u64` 含む）、`OwnedStruct` / `Result` / tagged union、`Vec`/`Slice`/`Pool`/`Arena` の純ネイティブ実装と平坦 Drop、`ASan/UBSan` + C/Wasm テスト。
- **Stage 3: C FFI（`*.c.d.ts`）・`Spawn` / `Ring`・RT Audio プリミティブ**（詳細設計: [STAGE3-DESIGN.md](STAGE3-DESIGN.md)）
  - `headercheck` 統合、Cross-thread trap、Node-API / Browser AudioWorklet ビルド。
- **Stage 4: `forAll` / 単一 C ビルド `mutate` / IR ベース SMT `prove` / 薄い `mcp`**（詳細設計: [STAGE4-DESIGN.md](STAGE4-DESIGN.md)）
  - 証明済み検査の `--release` 除去、witness 探索、MCP サーバ統合。
- **Stage 4.5（剪定・リファクタリング）: 脅威モデル再定義・バグ修正・重複統合**（詳細計画: [REFACTOR-PLAN.md](REFACTOR-PLAN.md)）
  - Tier 1（検証済み実バグ修正・無リスク重複削除）→ Tier 2（非サンドボックス方針に基づく脱出対策削減・`strict`/`managed` 規則単純化）→ Tier 3（共通 AST 型解決・`ir-walk` 統一・`prove.ts` 同期化/分割・C ランタイム `.h` 外出し/テーブル駆動化・Spawn/Worker/`@kw4r3n/triad-core` 整理）。
- **Stage 5: `@kw4r3n/triad-std`・実行基盤・拡張パッケージ・実アプリ構築**（詳細設計: [STAGE5-DESIGN.md](STAGE5-DESIGN.md)）
  - **5A（完了: `5351563`）**: `@kw4r3n/triad-std` 最小コア（`Fs`/`Proc`/`Clock`/`Random`/`Log`/`Json` + `Fake*`）・`Js` 例外境界・`u8` 一括転送・Node `--mode=app`/`triad run`・`examples/gzlog` 実証。
  - **5B-1（完了: `f9d4b49`）**: 解放 API 統一（`RtAudioBox.dispose`）・`HttpClient`/`Net`/`FakeNet`/`Url`・`@kw4r3n/triad-std/browser`・`@kw4r3n/triad-std/detmath` + 外部 1-TU 取込・Browser `--mode=app`・`@kw4r3n/triad-audio`（Web）・`examples/web-synth`。
  - **5C-1（完了: `462aba9`）**: 言語仕様の `szigyr` 遺産整理（`strict`/`rt` `Option` の `T | undefined` 一本化・`taggedUnion` 任意判別子化・`emit-managed-mutate.ts` 掃除）。
  - **5B-2（完了: `ccb3bd9`）**: 共有 SDL3 ネイティブ基盤 `@kw4r3n/triad-sdl`・`@kw4r3n/triad-audio/sdl`・`@kw4r3n/triad-display`（Web Canvas / SDL3 / `FakeDisplay`）・クロスプラットフォーム統合アプリ `examples/synth-pad`。
  - **5C-2（完了・Stage 5 完了／言語コア凍結）**: 独立回帰ベンチ `bench/workloads/` 移植・実測（`27fb76e` で C `--release` `0.92x`–`1.43x`・Wasm `--release` `1.00x`–`1.24x` 対 `rust-same`、Wasm `alloc_small` `56.00 ns`）、コード生成ホットパス最適化（`1a97beb` / `27fb76e`）、`Result<T, E>` 未使用診断 `E2015`（`5a0d6fc`）の実装を経て、残り先送り機能群（`FixedArray`/`SmallVec`・`OwnedCell`・`managed` 直接コンテナ生成・`SoaVec`・`BitSet`・`GrowArena`・`Distinct`/`sizeOf`）をすべて正式見送り確定とし言語コアを凍結した（[STAGE5-DESIGN.md §10](STAGE5-DESIGN.md#10-stage-5c-2-詳細設計確定-5c2-d1d5)）。
- **Post-Stage 5（完了）: 3 OS 対応・改善計画 Step 1〜6・単独ネイティブ実行ファイル基盤**
  - Linux / macOS / Windows 3 OS 対応（詳細: [CROSS-PLATFORM-DESIGN.md](CROSS-PLATFORM-DESIGN.md)）と [IMPROVEMENT-PLAN.md](IMPROVEMENT-PLAN.md) Step 1〜6（SMT 部分 havoc / `break` 合流、`triad run` キャッシュ指紋強化、3 OS CI / 公開前ゲート、`triad preview` / `triad init` 拡張、SDL3/Display 拡張、大規模ファイル分割）を完了。
  - 単独ネイティブ実行ファイル出力（`--target=native`）、`bytes()`、`Ptr.{cstr,ofSlice,ofConstSlice}`、`c:local:` ローカル C シム宣言、飽和キャスト `satI8`..`satI64`・`satU8`..`satU64`・`satUsize`、および `@kw4r3n/triad-std/native`・`@kw4r3n/triad-sdl/native` を整備した（詳細: [RHIFILL-HANDOFF.md](RHIFILL-HANDOFF.md)）。
