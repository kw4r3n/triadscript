# Microdaw-ts 改善調査で判明した TriadScript 側ハンドオフ

作成日: 2026-12-10  
ステータス: 対応完了（3.6 追対応 `Audio.openDevice -> AudioDevice.openStream` 実装済み・一部見送り／非採用）  
対象: `microdaw-ts`（`/home/kw4/Work/Projects/Tools/microdaw-ts`）→ TriadScript（`/home/kw4/Work/Projects/Tools/triadscript`）  
確認バージョン: TriadScript `0.20261209.1`（`ae4b974`） → `0.20261210.1`（`eb3e31b`、追対応後未リリース）  
関連ドキュメント: [AGENTS.md](../AGENTS.md) / [AI-GUIDE.md](AI-GUIDE.md) / [REALWORLD-REPORT-MICRODAW.md](REALWORLD-REPORT-MICRODAW.md) / [RHIFILL-HANDOFF.md](RHIFILL-HANDOFF.md)

---

## 対応結果サマリー

| 項目 | 状態 | 採用内容 | 見送り・非採用内容と理由 |
| :--- | :--- | :--- | :--- |
| **3.1** `@kw4r3n/triad-display/web` | 実装済み | `isFormTarget` に `BUTTON` / `SUMMARY` / `A` と `isContentEditable` 判定を追加 | `captureScope` オプション追加（`isFormTarget` 拡張で十分であり設定面を肥大化させないため） |
| **3.2** `triad mutate` 除外制御 | 一部実装 | `--all` 時に非テストローカルファイルがあれば `*.test.ts`/`*.spec.ts` を自動スキップ、CLI に反復可能な `--exclude=<path>` を追加 | 浮動小数クランプの自動ミュータント抑制（実バグ検出力を損なわないよう `// triad-equivalent[op]: ...` で明示抑制する方針） |
| **3.3** `triad prove` 浮動小数比較 | ドキュメント対応 | [AI-GUIDE.md](AI-GUIDE.md) に `f32`/`f64` 演算・比較は過剰近似（`exact: false`）で float 範囲 `ensures` が `unknown` になるため `triad test` / `t.forAll` を使う旨を明記 | 浮動小数区間伝播の追加（丸め・NaN 等に対し不健全になるリスクを回避） |
| **3.4** `.triad-cache/` 更新と競合 | 一部実装 | `readCompilerVersion()` を `prove.ts`（`computeIrFnCacheKey`）と `mutate.ts`（`nonFnContextHash`）のキャッシュキーへ追加 | ロック・原子的書換の再実装（`mergeWriteJsonCacheAtomic` に既存のロックと原子的書換があるため不要） |
| **3.5** `Url` デコードと例外禁止 | 一部実装 | `@kw4r3n/triad-std` に `Url.decodeComponent`（`Result<string, UrlError>`）と `Url.encodeComponent` を追加し [AI-GUIDE.md](AI-GUIDE.md) へ追記 | `decodeURIComponent` / `decodeURI` の `E5001` 禁止追加（既存コードや JS 相互運用を壊さないため） |
| **3.6** `Audio.openOutput` 遅延状態 | 実装済み（`AudioDevice` 導入） | `Audio.openDevice(config) -> AudioDevice`（確定済み `sampleRate` / `channels`、1 本排他の `openStream(kernel, initialState)`、`AsyncDisposable` によるストリーム・デバイス解放）を Web / SDL / FakeAudio へ追加し、`openOutput` は値渡し専用へ整理 | `(resolved) => S` コールバック版および `openOutputWith` 案（いずれも所有値のクロージャ捕捉・managed コンテナ格納禁止 `E3007` に抵触するため非採用） |

---

## 1. 背景と確認済みベースライン

`microdaw-ts` を TriadScript `0.20261204.1` から `0.20261209.1` へ更新し、コードベースの改善作業と全検証を実施した。  
`microdaw-ts` 側の最終実測結果は次のとおり。

- `pnpm run typecheck` と `pnpm run check`（全 27 ファイル）はエラー 0 件で通過した。
- `pnpm run test` は `57 passed, 0 failed`（`--backend=both`）、`pnpm run test:clap` は `10 passed, 0 failed` で通過した。
- `pnpm run prove` は `proved=594 failed=0 unknown=0 timeout=0`（81 関数、`z3-wasm@5.4.1`）で通過した。
- `pnpm run mutate` は `killed=177 survived=0 timeout=4 total=181 score=100%` で通過した。
- `build:node`、`build:desktop`、`build:web`、`build:webview` の 4 ビルドがすべて成功した。

この更新および改修の過程で、利用側ではなく TriadScript 本体側で解消すべき 6 件の課題を特定した。

---

## 2. 課題一覧

| 優先度 | パッケージ | 対象ファイル | 概要 |
| :--- | :--- | :--- | :--- |
| P1 | `@kw4r3n/triad-display` | [packages/display/src/web.ts](../packages/display/src/web.ts#L185) | `window` の `keydown` が HTML 側の `<button>` 等から `Space` と矢印キーを奪う |
| P1 | `@kw4r3n/triad-compiler` | [packages/compiler/src/mutate.ts](../packages/compiler/src/mutate.ts#L1409-L1440) | `triad mutate --all` がテストファイル自身を変異対象にし、CLI 除外フラグも無い |
| P2 | `@kw4r3n/triad-compiler` | [packages/compiler/src/prove-smt-expr.ts](../packages/compiler/src/prove-smt-expr.ts#L202) | `f32`/`f64` 比較が `exact: false` に落ち、浮動小数クランプの `ensures` が証明不能になる |
| P2 | `@kw4r3n/triad-compiler` | [packages/compiler/src/prove.ts](../packages/compiler/src/prove.ts#L54) | `.triad-cache/` がリリース版で無効化されず、並列実行の分離・ロックも無い |
| P2 | `@kw4r3n/triad-compiler` / `std` | [packages/compiler/src/ast-utils.ts](../packages/compiler/src/ast-utils.ts#L47) | `E1007` で `try/catch` を禁じる一方、例外を投げる `decodeURIComponent` を許可している |
| P3 | `@kw4r3n/triad-audio` | [packages/audio/src/index.ts](../packages/audio/src/index.ts#L45) | `openOutput` が実サンプルレート確定前に `initialState` を要求する |

---

## 3. 各課題の詳細と最小修正案

### 3.1 [P1] `@kw4r3n/triad-display/web` のウィンドウ `keydown` 奪取

- **該当箇所** [packages/display/src/web.ts](../packages/display/src/web.ts#L185-L192)（`isFormTarget`）および [同 L397-L436](../packages/display/src/web.ts#L397-L436)（`onKeyDown` / `onKeyUp`）。
- **事象** `isFormTarget` は `INPUT`、`TEXTAREA`、`SELECT` だけを除外している。そのため Canvas と HTML パネルが同居する UI（[webview-api.ts](../../microdaw-ts/webview-api.ts)）で `<button>`、`<summary>`、`<a>` にフォーカスがある状態でも、`window` の `keydown` が `Space` と矢印キーを `preventDefault()` して Canvas 側へ送ってしまう。
- **最小修正案**
  1. `isFormTarget` に `BUTTON`、`SUMMARY`、`A`、および `isContentEditable` 要素の判定を追加する。
  2. または `WebDisplayOptions` に、Canvas 自身のフォーカス時のみキーを捕捉するオプション（`captureScope: "window" | "canvas"` など）を追加する。
- **受け入れ確認** HTML ボタンへフォーカスした状態で `Space` を押した際、ボタンの `click` が発火し Canvas 側の `keyDown` キューへ `Space` が入らないこと。

### 3.2 [P1] `triad mutate --all` のテストファイル自身変異と CLI 除外手段の不足

- **該当箇所** [packages/compiler/src/mutate.ts](../packages/compiler/src/mutate.ts#L128)（`skipFiles`）、[同 L1398-L1440](../packages/compiler/src/mutate.ts#L1398-L1440)（`if (all)`、`unionTargetFiles`）。
- **事象** `microdaw-ts` の [mutate.test.ts](../../microdaw-ts/mutate.test.ts) に `auto.ts` と `pitch.ts` のテストを追加して `triad mutate --all --fail-on-survived mutate.test.ts` を実行したところ、`auto.ts`（85 件）と `pitch.ts`（48 件）に加え、`mutate.test.ts` 内の `"use owned"` テスト補助関数自身にも 36 件の `SURVIVED` が発生した（合計 `survived=169`）。
  - 内部 API には `opts.skipFiles` が存在するが、CLI から指定できない。
  - `"use rt"` の浮動小数クランプ境界（`x < 0.0` を `x <= 0.0` へ変異）や `edo === 0`（`0 -> 1` へ変異）のような等価ミュータントが大量に残るため、`mutate.test.ts` へ `auto.ts` / `pitch.ts` を組み込めず `scl.ts` と `wav.ts` のみに戻す必要が生じた。
- **最小修正案**
  1. `triad mutate --all` 時、エントリとなるテストファイル自身（または `*.test.ts`）をデフォルトで変異対象から除外する。
  2. CLI に `--exclude=<path>` / `--skip=<path>`（`opts.skipFiles` 接続）を追加する。
  3. 等価ミュータントになりやすい単調境界クランプパターン（`if (x < 0.0) x = 0.0` 等）への抑制または分類を整備する。
- **受け入れ確認** `*.test.ts` 内に `"use owned"` ヘルパーを書いても `triad mutate --all` がテストファイル自身を変異対象にしないこと。

### 3.3 [P2] `triad prove` の浮動小数比較抽象化による `ensures` 制限

- **該当箇所** [packages/compiler/src/prove-smt-expr.ts](../packages/compiler/src/prove-smt-expr.ts#L198-L203)（`fresh("Bool", "cmp")`、`exact: false`）。
- **事象** 整数型以外の `<`、`<=`、`>`、`>=` が無制約の fresh bool へ抽象化される。そのため [auto.ts](../../microdaw-ts/auto.ts#L83-L114) の `applyShape` のような `f64` クランプ関数へ `ensures((r: f64) => r >= 0.0 && r <= 1.0)` を付けると `unknown` になり、`triad prove --strict` が失敗する。
- **最小修正案**
  1. クランプ分岐（`if (x < lo) x = lo` 等）に対する最小限の区間伝播ルールを追加する、または
  2. `f32`/`f64` の値域比較は現状 SMT 非対応である旨をエラーヒントおよび [AI-GUIDE.md](AI-GUIDE.md) に明記し、不要な試行錯誤を防ぐ。
- **受け入れ確認** 診断メッセージまたは対応拡張により、DSP 関数の `f64` `ensures` 可否が実行前に判断できること。

### 3.4 [P2] `.triad-cache/` のバージョン無効化漏れと並列実行競合

- **該当箇所** [packages/compiler/src/prove.ts](../packages/compiler/src/prove.ts#L54)（`PROVE_VERSION = "triad-ir-v6"`）と [同 L245-L259](../packages/compiler/src/prove.ts#L245-L259)（`computeCacheKey`）、および [packages/compiler/src/mutate.ts](../packages/compiler/src/mutate.ts#L69)（`MUTATE_CACHE_VERSION = "triad-mutate-v1"`）。
- **事象** キャッシュキーに `@kw4r3n/triad-compiler` のパッケージバージョン（またはビルド識別子）が含まれない。実際に `0.20261204.1` から `0.20261209.1` へ更新した直後の `triad prove`（77/77 関数）と `triad mutate`（181/181 件）がすべて旧キャッシュにヒットし、`.triad-cache/prove.json` 内にも過去の `0.20261201.2` パスのエントリが残留したままだった。また `--cache-dir` 指定やファイルロックが無いため、並列ワーカーや並列 CI から同時に実行すると `.triad-cache/` が競合する。
- **最小修正案**
  1. `computeCacheKey` と `mutate.ts` のハッシュにコンパイラパッケージのバージョンを含める。
  2. 原子的書換と古いエントリの整理（または `--cache-dir=<dir>` オプションと簡易ロック）を導入する。
- **受け入れ確認** コンパイラのマイナー／パッチ更新直後の初回 `prove` / `mutate` が旧版のキャッシュを再利用しないこと。

### 3.5 [P2] `E1007`（`try/catch` 禁止）と例外を投げる `decodeURIComponent` の非対称性

- **該当箇所** [packages/compiler/src/ast-utils.ts](../packages/compiler/src/ast-utils.ts#L47-L73)（`BANNED_AMBIENT_GLOBALS`、`BANNED_AMBIENT_MEMBERS`）と [packages/std/src/url.ts](../packages/std/src/url.ts#L503-L523)（`Url.parseQuery`）。
- **事象** `JSON.parse` は `E1007` 環境下での例外回避のために禁止され `Json.parse` へ誘導される一方、`URIError` を投げる `decodeURIComponent` / `decodeURI` は `triad check` を素通りする。`microdaw-ts` では `try/catch` 禁止下で `URIError` を防ぐため、[webview-api.ts](../../microdaw-ts/webview-api.ts#L913-L968) に自前の 55 行の UTF-8 パーセント検証器（`isValidPercentUtf8`）を書く必要があった。
- **最小修正案**
  1. `@kw4r3n/triad-std` の `Url` に `Url.decodeComponent(raw: string): Result<string, UrlError>`（および `Url.encodeComponent`）を追加する。
  2. `BANNED_AMBIENT_GLOBALS` に `decodeURIComponent` と `decodeURI` を追加し、`Url.decodeComponent` / `Url.parseQuery` を案内する。
- **受け入れ確認** `triad check` が `decodeURIComponent` を診断で案内し、`Url.decodeComponent("%ZZ")` が例外を投げず `Result.err` を返すこと。

### 3.6 [P3] `@kw4r3n/triad-audio` `openOutput` と実サンプルレート確定順序

- **該当箇所** [packages/audio/src/index.ts](../packages/audio/src/index.ts#L45-L49)（`Audio.openOutput`）。
- **事象** `openOutput<S>(config, kernel, initialState)` はオーディオデバイスを開いて実サンプルレート `AudioStream.sampleRate` が確定する前に `initialState` を渡す設計になっている。デバイスが要求レート以外で開いた場合、イベント時刻やリバーブ遅延長がずれたまま再生が始まる。
- **最小修正案** `initialState` に `S | ((resolved: NormalizedAudioConfig) => S)` を受け取れるオーバーロード（または `openOutputWith`）を追加し、既存の直接渡しと後方互換を保つ。
- **受け入れ確認** バックエンドが実サンプルレートを確定した後に、そのレートで構築された状態 `S` を `RtAudioKernel.init` へ渡せること。

#### 3.6 追検証結果（`0.20261210.1` 実測）

- **再現場所** [main.ts](../../microdaw-ts/main.ts)（`--play`）および [daw-ui.ts](../../microdaw-ts/daw-ui.ts) で、`buildEngineFromSong`（戻り値 `{ tx: RingTx<EngineCmd>, state: OwnedStruct<EngineState> }`）を `(resolved) => S` ファクトリ内から呼び、外側の変数へ `tx` を代入しようとすると `triad check` が次の 2 エラーで失敗する。
  - `E3007: Owned value 'tx' cannot be captured by a closure`
  - `E3003: Cannot partially move owned field 'tx' / 'state' out of OwnedStruct`
- **原因** `state` が `RingRx` を所有し、呼び出し側がペアとなる `RingTx` を受け取る構造では、`RingTx` も `RingRx` もクロージャで捕捉できないため、単一値 `S` だけを返す `(resolved) => S` 形式から `tx` を取り出すことも、外で作った `rx` を中へ渡すこともできない。
- **追加修正結果（`AudioDevice -> openStream` 採用）**
  - 案 1 の `openOutputWith` は `(resolved) => ({ state, handle })` の時点で所有値を managed オブジェクトリテラルへ格納するため `E3007` に当たり不成立。`(resolved) => S` コールバック版も中途半端な選択肢を残すため削除し、`openOutput` は単純な値渡し専用へ戻した。
  - デバイス開設（実 `sampleRate` 確定と `AudioContext` / SDL ロードの所有）とストリーム生成を分離した `Audio.openDevice(config) -> AudioDevice`（`sampleRate` / `channels` / `bufferFrames?`、`openStream(kernel, initialState)`、`close()`、`AsyncDisposable`）を `@kw4r3n/triad-audio` 全バックエンド（Web / SDL / FakeAudio）へ実装した。1 デバイスにつきアクティブストリームは 1 本まで（既存ストリーム開放前の重複 `openStream` は `EBUSY`）とし、曲再読込時は前ストリームを `close()` してから `openStream` を再実行し、`device.close()` でアクティブストリームと所有 `AudioContext` を一括解放する。
  - `OwnedStruct<{ tx: RingTx<i32>, state: OwnedStruct<...> }>` を返すエンジンの初回起動＋同一デバイス上での再読込が `triad check`（エラー 0 件）を通過することを確認した。
  - 今後も実行時設定確定後に所有値を構築・借用する API は、コールバックや使い捨て中間トークンではなく、下位セッション／デバイスを分離する 2 段階 API（`openDevice -> openStream` 型）で統一する方針を [AGENTS.md](../AGENTS.md) §2 と [AI-GUIDE.md](AI-GUIDE.md) へ明記した。
