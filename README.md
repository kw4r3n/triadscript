# TriadScript

**TriadScript**（CLI: `triad` / 拡張子: `.ts`）は、TypeScript の事前学習資産とエコシステム（npm・C ライブラリ）に乗りつつ、**3 層構造（Triad: `managed` / `strict` / `rt`）**・**明示的権限渡し**・**契約と検証（`requires` / `ensures` / `forAll` / `mutate` / SMT `prove`）**・**ゼロ天井のネイティブ/Wasm 実行** を両立する AI ファースト言語プロジェクトです。

前身プロトタイプ `szigyr`（v1）の棚卸しと技術的再検討を経て、**標準 `tsc` / VS Code で赤波線ゼロのまま動く `.ts` 統一アーキテクチャ**として v0 から再設計・構築しています。

## 3 層構造（The Triad）

1. **`managed`（既定）**: TS 意味論を原則変えない広域の健全サブセット。型検査は TypeScript 7（`tsgo`）`Checker` に委譲し、TriadScript オーバーレイが健全性（`any` / `as` / `!` / `throw`）・暗黙効果（ambient global / 大域可変状態）・曖昧構文（`var` / `==` / 暗黙 truthiness）を検査します。
2. **`strict`（`"use owned"`）**: 所有権・二級借用（`Ref<T>` / `Mut<T>`）・`Native & Copy` 要素による平坦レイアウトとスコープ終端の決定的 Drop を備えたネイティブ層。型付き IR を経由して **C（Node-API + C FFI）と Wasm のみ** にコンパイルします（JS エミュレーションなし）。
3. **`rt`（`"use rt"`）**: `strict` から確保・解放・権限・再帰を除いたリアルタイム安全層。型付き IR 上の SMT 証明によりトラップゼロを静的に検証します。

## 技術スパイクの実行（Stage 0）

```bash
pnpm install
pnpm run typecheck:sample   # 無改造の標準 tsc でサンプル .ts がエラー 0 で通ることを確認
pnpm run typecheck          # ワークスペース全体の tsc 検査
pnpm run spike              # 4 つの技術リスク検証スパイク（tsgo Checker / オーバーレイ / C / Wasm）
pnpm test                   # Vitest 検証スイート
```

## 設計ドキュメント

- [docs/DESIGN-v0.md](docs/DESIGN-v0.md) — `szigyr` v1 の棚卸し総括、TriadScript v0 の設計方針・アーキテクチャ・資産移植台帳・ロードマップ
- [AGENTS.md](AGENTS.md) — 開発時の不変ガードレールと設計原則
