# TriadScript 開発ガードレール（AGENTS.md）

> **どちらの作業かで読むファイルが違う:**
> - **コンパイラ・標準ライブラリ自身の開発**: 本ファイル（`AGENTS.md`）と [docs/DESIGN-v0.md](docs/DESIGN-v0.md) / [docs/REFACTOR-PLAN.md](docs/REFACTOR-PLAN.md) に従う。
> - **TriadScript（`.ts`）でアプリ・ライブラリを書く／検証する**: 本ファイルは不要。[docs/AI-GUIDE.md](docs/AI-GUIDE.md) を参照（人間向け解説は [docs/LANGUAGE.md](docs/LANGUAGE.md)）。

TriadScript（CLI `triad` / 拡張子 `.ts`）は、前身 `szigyr`（v1）の棚卸しから導かれた設計軸を守るために、以下の原則と境界を不変条件として開発する。詳細は [docs/DESIGN-v0.md](docs/DESIGN-v0.md) を参照。

## 1. 最上位の判断基準

1. **学習量の暴力＋成熟エコシステムに乗る**: AI が持つ TS の事前学習知識と、`tsc` / `tsserver` / `npm` / C のエコシステムをそのまま活かす。
2. **他者が結果を信じる機能と物理的制約に絞る**: 健全性・権限渡し・契約・テスト/変異/証明・リアルタイム性（`rt`）と速度に集中する。
3. **設計品質を上げる制約は許容する**: AI に多少の修正を強いても、明らかにバグを減らし良い設計（データ指向レイアウト、明示的エラー処理、純粋/効果分離）へ導く制約は残す。一方、根拠のない禁止や暗黙の意味すり替えは入れない。

## 2. 守るべきアーキテクチャ不変条件（やらないこと）

- **`managed` 層の型検査を自作しない**: `managed` の型推論・絞り込み・構造的部分型・`npm` `.d.ts` 解決は TypeScript 7（`tsgo`）の `Checker` に委譲し、TriadScript 側は「健全性・権限・契約・層境界」のオーバーレイ検査だけを行う。
- **`managed` で JS/TS 標準の意味論を書き換えない**: `indexOf === -1`、`?` / `undefined`、`noUncheckedIndexedAccess`（`T | undefined`）等をそのまま使う。安全な検証済み API が欲しい場合は別名 API（例: `Json.parse`）として提供する。
- **無改造の標準 `tsc` / VS Code で赤波線を出す構文を持ち込まない**: 全ファイル `.ts` を厳守する。`i64`/`u64` は `bigint`（`1n`）に揃え、C FFI 宣言は `*.c.d.ts` に分離し、`Ref<T>` / `Mut<T>` / `OwnedStruct<T>` / `Vec<T>` / `Capability` 等は標準 TS 型として定義する。
- **`strict` / `rt` の JS エミュレーションを復活させない**: `strict` / `rt` は専用の小規模検査器＋**型付き IR** を通し、バックエンドは **C（Node-API / 単独ネイティブ実行ファイル、Linux・macOS・Windows）と Wasm（Node / Browser / AudioWorklet）の 2 系統のみ** とする。
- **`strict` / `rt` を JS バッキングや生の AST+WeakMap 結合で作らない**: メモリ実体は純ネイティブ確保＋スコープ終端の平坦 Drop とし、C/Wasm/SMT `prove`/C `mutate` はすべて共通の型付き IR から生成する。
- **ドメイン I/O 権限をコンパイラ本体へハードコードしない**: コンパイラ内蔵は `Alloc` / `Ffi` / `Js` / `Spawn` / RT コールバック基盤＋汎用 `Capability` マーカー型だけに限定する。`Fs` / `Net` / `Proc` / `Clock` / `Random` / `Log` 等は `@kw4r3n/triad-std`、メディア系（`Display` / `Audio` / `Sdl`（`@kw4r3n/triad-sdl`））は拡張パッケージへ分離する。
- **既存 TS ツールで足りる機能を抱え込まない**: LSP・VS Code 拡張は TS 本家へ、npm バンドルは `esbuild` 等へ委譲する。
- **敵対的 JS サンドボックス的脱出追跡を行わない**: TriadScript は AI・開発者のうっかりミス防止と C/Wasm メモリ安全・`--release` 健全性を担保するコンパイラであり、悪意ある JS 呼び出し元を静的に封じるサンドボックス（SES 等）ではない。リフレクション（`Object.defineProperty` エイリアス・`Reflect.apply`・`fn.constructor`）、動的/算出キー・バレル経由の偽造追跡、`.bind()` 転送再現、透過 `Ref`/`Mut` 越しの高階型体操逆推論などのモグラ叩き的追跡をコンパイラへ積み増さない。境界の単純化は `shortcut:` と設計書に明記し、実行時のメモリ安全性は C/Wasm 境界防御（`T008`/`T013`・2-phase getter 防御・ハンドルタグ）へ委ねる。
- **所有値・借用を JS クロージャで受け渡す Capability API を設計しない**: `OwnedStruct`・`Vec`・`RingTx` 等の所有値や `Ref`/`Mut` 借用はクロージャ捕捉および managed コンテナ格納が禁止される（`E3007` / `E3004`）。デバイス設定（実サンプルレートや画面形式等）を実行時に確定した上で呼び出し側が所有値ペアを構築する必要がある場合は、コールバック版（`(resolved) => S`）や使い捨て中間トークンではなく、下位資源のセッション／デバイスを分離したクロージャ不要の 2 段階 API（`openDevice(config) -> AudioDevice` のように確定済みメタデータ・`openStream(...)`・`AsyncDisposable` による配下解放を持つドメインハンドル）で統一する。

## 3. 参照資産

- TriadScript 言語でアプリやライブラリを記述・検証する AI エージェント向けの実用リファレンスは [docs/AI-GUIDE.md](docs/AI-GUIDE.md)（人間向け解説は [docs/LANGUAGE.md](docs/LANGUAGE.md)）を参照。
- 前身 v1 リポジトリ `/home/kw4/Work/Projects/Tools/szigyr` は参照・移植元として変更せず保持する。
- 実験段階の近道には `shortcut: <制限>, <いつ拡張するか>` の 1 行コメントを残す。
- Stage 4 完了後の全体剪定・リファクタリング方針および非サンドボックス境界の詳細は [docs/REFACTOR-PLAN.md](docs/REFACTOR-PLAN.md) を参照。レビュー指摘を理由に `shortcut:` で確定した境界を無断で再膨張させない。
