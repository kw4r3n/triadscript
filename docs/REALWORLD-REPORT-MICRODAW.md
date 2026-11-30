# 実運用テスト報告: 外部プロジェクトからの Microdaw 書き直し検証

外部プロジェクト（`/home/kw4/Work/Projects/Tools/microdaw-ts`）から GitHub Packages 公開版の `@kw4r3n/triad-*` パッケージをインストールし、Zig 製純正律 DAW `microdaw`（27,868 行）の縦切り（`.microdaw` v2 パーサ・純正律/EDO 周波数計算・ゼロアロケーション `"use rt"` シンセ＋先読みリミッタエンジン・16-bit WAV 書き出し・CLI・Canvas/AudioWorklet WebView UI）を TriadScript で書き直して検証した記録。

---

## 0. 実装スコープと検証結果サマリ

- **外部プロジェクト**: `/home/kw4/Work/Projects/Tools/microdaw-ts`
  - `pitch.ts`（`"use rt"` 純正律 `Ratio` 演算・`gcdU64`・JI/EDO 周波数変換）
  - `song.ts`（`managed` `.microdaw` v2 パーサ・イベント展開・`buildEngineFromSong`）
  - `dsp.ts`（`"use owned"` + `"use rt"` 256 ボイス polyBLEP シンセ・ADSR・パン・先読みリミッタ `LIMITER_LEN=240`・`rtAudioKernel`）
  - `wav.ts`（`managed` 16-bit stereo 48 kHz RIFF/WAVE エンコーダ）
  - `main.ts`（Node CLI: `--check` / `--render` / `--play` via `@kw4r3n/triad-audio/sdl`）
  - `web-main.ts`（Browser/WebView GUI: `@kw4r3n/triad-display/web` + `@kw4r3n/triad-audio/web` で動作するピアノロール＋トランスポート）
  - `test.ts`（`t.forAll`・`FakeAudio`・`t.withAllocBudget(0, ...)` を含む 6 テスト）
- **実測した検証コマンド結果（`microdaw-ts` 内 / GitHub Packages `0.20261201.2`・`@kw4r3n/triad-sdl` 直接依存なし・コールドキャッシュで再検証済み）**:
  - `tsc --noEmit`: 0 エラー（無改造の TypeScript 7.0.2 で通過）
  - `triad check pitch.ts song.ts dsp.ts wav.ts demo-song.ts main.ts web-main.ts test.ts`: 0 エラー
  - `triad test --backend=both --all test.ts`: **6 passed, 0 failed**（C / Wasm 差動通過）
  - `triad prove --strict pitch.ts`: **proved=16 failed=0 unknown=0 timeout=0**
  - `triad prove --strict dsp.ts`: **proved=50 failed=0 unknown=23 timeout=0**（詳細は 2.4 節）
  - `triad run main.ts -- --check` / `--render`: `demo.microdaw`（83 イベント / 30.60s）から `5,876,200` バイト（48 kHz stereo PCM, peak `-24.25 dBFS`）の有効な WAV を出力、`septimal.microdaw` / `blue31.microdaw` / `surge.microdaw` の `--check` も通過
  - `triad build --target=node --mode=app --release -o dist-node main.ts`: `native.node` + `app.js` + `triad-worker.js` を生成（`63 checks eliminated`）し、`node dist-node/app.js --check` が動作
  - `triad build --target=browser --mode=app --release -o dist-web web-main.ts`: `module.wasm` + `app.js` + `boot.js` + `index.html` + `triad-worker.js` + `triad-worklet.js` を生成（`63 checks eliminated`）
  - **実ブラウザ実測（COOP/COEP 配信経由 `dist-web/`）**: 1024×600 Canvas 上のピアノロール描画・`PLAY`/`PAUSE` 遷移・グリッドクリックによるシーク・`AudioWorklet` 初期化（`Audio 48000Hz`）がコンソールエラー・Trap 表示なしで動作することを確認

---

## 1. 外部プロジェクト導入・CLI・パッケージ解決での摩擦

### 1.1 GitHub Packages 認証の案内不足（401 Unauthorized）
- [README.md](../README.md#L50-L54) の外部プロジェクト導入手順にはプロジェクト `.npmrc` への `@kw4r3n:registry=https://npm.pkg.github.com` しか書かれていなかったが、GitHub Packages は public パッケージのメタデータ取得でも `_authToken`（`read:packages`）が必須であり、未設定のまま `pnpm add @kw4r3n/triad-core` を実行すると **401 Unauthorized** になる。
- `~/.npmrc` に `//npm.pkg.github.com/:_authToken=...` が必要である点を README に明記すべき（本報告後に README へ追記済み）。

### 1.2 pnpm v12 のビルドスクリプト承認と公開猶予設定
- 外部で `pnpm add -D @kw4r3n/triad-compiler` を実行すると、`esbuild@0.28.2` のポストインストールスクリプトに対して `ERR_PNPM_IGNORED_BUILDS` で一度失敗する（[README.md](../README.md#L61) の注記どおり `pnpm-workspace.yaml` の `allowBuilds: { esbuild: true }` へ書き換え＋再 `pnpm install` が必要）。
- また pnpm v12 は `minimumReleaseAgeExclude` を `pnpm-workspace.yaml` へ自動追記するため、単発外部プロジェクトでも `pnpm-workspace.yaml` が生成される。

### 1.3 `triad run` / `triad build --target=node|browser` における間接 `@kw4r3n/triad-sdl` 解決バグ（重要・修正済み）
- **現象**: `microdaw-ts` に `@kw4r3n/triad-audio`（依存に `@kw4r3n/triad-sdl` を持つ）だけを入れて `triad run main.ts` を実行すると、実行時に以下で落ちた。
  ```text
  Error [ERR_MODULE_NOT_FOUND]: Cannot find package '@kw4r3n/triad-sdl' imported from .../.triad-cache/run/.../app.js
  ```
- **原因**: [packages/compiler/src/build-node.ts](../packages/compiler/src/build-node.ts#L236-L241) の `nodeExternalPlugin`（および [packages/compiler/src/build-browser.ts](../packages/compiler/src/build-browser.ts#L705-L718) の `browserCorePlugin`）が、`@kw4r3n/triad-*` 解決時に `resolveExternalPackageEntry(args.path, rootDir, "runtime")` を呼び、**常にプロジェクトルート `rootDir` 起点**で探索していたため。
  - `triadscript` モノレポ自身はルート `package.json` の `devDependencies` に `@kw4r3n/triad-sdl` を直接持っているため顕在化しなかったが、**外部 pnpm プロジェクト**では `@kw4r3n/triad-sdl` が `node_modules/.pnpm/...` 配下に隔離され、`rootDir/node_modules/@kw4r3n/triad-sdl` に存在しない。
  - その結果 `external: true` にフォールバックし、生成された `.triad-cache/run/.../app.js` や `dist-node/app.js` からの ESM import が解決不能になる。
- **当初の回避策（`0.1.0` 時）**: 利用側プロジェクトで `pnpm add @kw4r3n/triad-sdl` を明示追加する必要があった。
- **コンパイラ側の対応（修正・実地再検証済み）**: [packages/compiler/src/pkg-resolve.ts](../packages/compiler/src/pkg-resolve.ts) の `resolveExternalPackageEntry` に `fallbackFromDir` を追加し、[packages/compiler/src/build-common.ts](../packages/compiler/src/build-common.ts) の `resolveBuiltTriadPackageEntry` 経由で `args.resolveDir` 起点（`tmpDir` 内は `rootDir` にフォールバック）から解決するよう修正した。GitHub Packages `0.20261201.2` 公開後、`microdaw-ts` から `@kw4r3n/triad-sdl` を削除し `node_modules/@kw4r3n/triad-sdl` が存在しない状態で `triad run`・`triad build --target=node`・`triad build --target=browser` のすべてが通過することを確認済み。

### 1.4 `triad init` の生成物
- `triad init --mcp` は既に `package.json` / `.npmrc` が存在するとスキップするため、`pnpm add` 後に実行すると `package.json` の `scripts` が追加されない（先発で `triad init` してから `pnpm add` するか、`--force` を付ける前提の設計）。また `tsconfig.json` の `include` が `["./*.ts", "./*.c.d.ts"]` 固定なため、ファイルをサブディレクトリ（例: `src/*.ts`）に分けたい場合は手動で `tsconfig.json` を書き換える必要がある。

---

## 2. 言語・型・3 層設計（`managed` / `strict` / `rt`）で書きづらかった点

### 2.1 `FixedArray<T, N>` 不在による `"use rt"` バッファ取り回し
- Microdaw の Zig 版では `voices: [256]Voice` や `delay: [2][240]f32` を値型固定長配列として `Engine` 構造体へ埋め込めるが、TriadScript では `FixedArray<T, N>` / `SmallVec<T, N>` が Stage 5 で見送られている（[docs/AI-GUIDE.md](AI-GUIDE.md#L187)）。
- そのため `dsp.ts` では `EngineState` に `Vec.filled<Voice>(alloc, MAX_VOICES, ...)` や `limDelayL`/`limDelayR`/`limR`/`limH` の 4 本の `Vec` を持たせ、`voiceCount: usize` を手動管理し、`"use rt"` 内では `voices.get(i)` / `voices.set(i, ...)` のみを使う形になった。
- 動作・アロケーションゼロ保証（`t.withAllocBudget(0, ...)`）自体は問題なく達成できるが、以下の冗長さが発生した:
  1. `voices.get(i)` は `Voice`（Copy レコード）を値コピーで返すため、1 フィールド（`phase` や `stage`）だけ更新したくても全 10 フィールドを `{ endFrame: v.endFrame, phase: nextPhase, ... }` と書き直して `voices.set(i, ...)` する必要がある。
  2. 1 つの構造体内に複数本の同じ長さの `Vec` があると、SMT 証明側へ `state.limDelayL.length === limLen && state.limDelayR.length === limLen && ...` を毎回明示する必要がある。

### 2.2 厳密数値型（`E2003`）と変換密度
- `"use rt"` / `"use owned"` で暗黙拡幅が一切許されないため、`dsp.ts` のように `usize`（配列添字）・`u32`（パート番号・乱数）・`u64`（サンプル時刻）・`i32`（波形/ステージ列挙）・`f32`（PCM/パート設定）・`f64`（位相/リミッタ係数）が混在する DSP コードでは `f64(...)`・`f32(...)`・`usize(...)`・`u64(...)` の明示変換が高密度になる。
- 特に注意が要った点:
  - `u32` ビット列をそのまま `i32(x)` へ変換すると符号ビットが立っている値で `T003` トラップになる（Zig の `@bitCast` に相当する無損失再解釈がない）。ノイズ生成では `f64(noise) / 2147483648.0 - 1.0` へ書き換えて回避した。
  - `usize` のループ加算でも `usize(i + usize(1))` と書かないとリテラル・型整合で引っかかりやすい箇所がある。

### 2.3 定数テーブル欠如とモジュール初期化制約（`E5002`）
- `managed` 層でもトップレベル `let` 禁止（`E5002`）が効いているため、たとえば `SongDoc` 構築時に可変配列 `clips` へ詰め替える処理は関数ローカルに閉じ込める必要がある（これは設計品質にプラスに働く一方、大きな静的データテーブルを持ちたい場面では `detmath.ts` の `ipio2At` のように `switch`/関数化が必要になる）。

### 2.4 SMT `prove --strict` の通る範囲と詰まりどころ
- **`pitch.ts`（純粋な整数・小関数群）**: `gcdU64`・`reduceRatio`・`mulRatio`・`divRatio`・`inPitchRange`・`ratioToHz` の全 7 関数（16 VC）が `proved=16 failed=0 unknown=0` で完全証明できた。なお `gcdU64` では最初 `invariant(x <= a)` と書いて Z3 から反例（`a < b` の初回反復で `x` と `y` が入れ替わる）を出され、`lim = max(a, b)` へ直してバグ/仕様ミスを防げた。
- **`dsp.ts`（多段ループ＋可変 `OwnedStruct` フィールドを持つ RT カーネル）**: `emptyVoice`〜`writeFrameOut` の 14 個の補助関数は `failed=0 unknown=0` で証明できたが、約 250 行・多重 `while` を持つ `renderMicrodaw` では **23 個の `unknown`** が残った（`failed=0`）。主な理由:
  1. 外部ヘルパー `releaseAllVoices(state)` をループ内で呼ぶと、`Mut<OwnedStruct<EngineState>>` 越しに他のフィールド（`voiceCount` や `limR.length`）が不変である事後条件を Z3 に伝えにくい。
  2. 多重ネストループ内での複数 `Vec` 境界（`voices`, `parts`, `events`, `limR`, `limH`, `limDelayL`, `limDelayR`）を 1 関数の VC にまとめるとソルバが `unknown` になりやすい。
  - 実務上の落とし所としては、**数学・境界の要所（`pitch.ts` や `writeFrameOut` 等）を小関数に切って `prove --strict` を通し、巨大な統合オーディオコールバックは `t.withAllocBudget(0, ...)` + `triad test --backend=both` + `triad build --release` で検証する**運用が現実的だった。

---

## 3. SDL3 GUI（`@kw4r3n/triad-display/sdl` / `@kw4r3n/triad-sdl`）の限界と WebView 比較

オリジナルの `microdaw/src/main.zig`（15,492 行）は SDL3 + SDL3_ttf で全 UI を自前描画しているが、現行の `@kw4r3n/triad-display` / `@kw4r3n/triad-sdl`（[packages/sdl/src/addon-c.ts](../packages/sdl/src/addon-c.ts)）をそのまま使って同等のデスクトップ GUI を書くことには明確な上限がある。

| 機能 | オリジナル `microdaw`（Zig + SDL3） | 現行 `@kw4r3n/triad-sdl`（[addon-c.ts](../packages/sdl/src/addon-c.ts)） | 影響 |
| :--- | :--- | :--- | :--- |
| **ウィンドウリサイズ** | 最小 `640×360` で動的リサイズ対応 | `SDL_CreateWindowAndRenderer(..., 0u, ...)` でリサイズ不可、`resize` イベントも未公開 | レイアウトが初期サイズ固定になる |
| **フォント描画** | `SDL3_ttf`（`NotoSansMono-Regular.ttf` 13px）＋文字幅計測 | `SDL_RenderDebugText` のみ（8×8 固定ビットマップ、ASCII のみ、計測 API なし） | 日本語・比率分数・高密度ピアノロールの視認性・レイアウト計算が厳しい |
| **クリップボード** | `SDL_SetClipboardText` / `GetClipboardText` で `note` テキストコピー | 未公開 | DAW のクリップボード連携不可 |
| **ベクタ図形** | 三角形（再生/前後/ピッカー矢印）、任意多角形 | `fillRect` / `strokeRect` / `drawLine` / `blitRgba` のみ | トランスポートアイコンや複雑なカーブ描画を線分分解か RGBA ブリットで代替する必要がある |
| **イベント種別** | テキスト入力（`SDL_EVENT_TEXT_INPUT`）、ウィンドウフォーカス等 | `pointerDown/Move/Up`, `wheel`, `keyDown/Up`, `close` | 数値入力・日本語 IME 入力が組めない |

### WebView / Browser UI との比較
- 同じ `song.ts` + `dsp.ts` エンジンを `@kw4r3n/triad-display/web` + `@kw4r3n/triad-audio/web` に繋いだ `web-main.ts` は、`triad build --target=browser --mode=app` でそのまま Wasm + AudioWorklet アプリとしてビルドでき、実ブラウザ上でも `Audio 48000Hz` の AudioWorklet 駆動・Canvas 2D ピアノロール・シーク・一時停止がエラーなしで動作した。
- **ブラウザ配信時の必須条件（COOP/COEP）**: `dist-web/` の `Ring<T>` / `AudioWorklet` は `SharedArrayBuffer` に依存するため、`Cross-Origin-Opener-Policy: same-origin` と `Cross-Origin-Embedder-Policy: require-corp` ヘッダを付与する HTTP サーバーが必要（`file://` 直開きや通常の静的サーバーでは `crossOriginIsolated` にならず動作しない）。現状 `triad` CLI には COOP/COEP 付きの簡易プレビューサーバー（`triad preview` 相当）が無いため、外部プロジェクト側で `serve-web.mjs` のような薄い静的サーバーを用意する必要があった。
- 現時点の TriadScript で本格的な DAW UI を組むなら、以下の 2 択になる:
  1. **WebView / Browser UI 方式（推奨・即戦力）**: コア DSP（`dsp.ts`）と理論演算（`pitch.ts`）を `"use rt"` で書いて Wasm AudioWorklet に載せ、UI 側は Browser / WebView（Canvas 2D や標準 DOM / Web フロントエンド、あるいは Node 側 `@kw4r3n/triad-std` HTTP サーバー＋ローカル WebView）に任せる。
  2. **`@kw4r3n/triad-sdl` 拡張方式**: ネイティブ SDL3 ウィンドウ単体にこだわるなら、`@kw4r3n/triad-sdl` に `SDL_WINDOW_RESIZABLE` + `resize` イベント、`SDL3_ttf`（`drawText` フォント指定＋`measureText`）、クリップボード API、`fillTriangle` 等を追加する必要がある（あるいは `*.c.d.ts` + `"use unsafe"` で直接 SDL3/SDL3_ttf を呼ぶ）。

---

## 4. CLAP プラグインホスティングの壁

オリジナルの `microdaw/src/clap.zig`（1,224 行）を TriadScript へそのまま移植しようとすると、現行の C FFI 設計（[packages/compiler/src/cdecl.ts](../packages/compiler/src/cdecl.ts)、[docs/AI-GUIDE.md](AI-GUIDE.md#L120-L124)）との間に大きなギャップがある。

1. **動的ロード（`dlopen` / `dlsym`）前提のプラグインアーキテクチャ**:
   - CLAP はコンパイル時にリンクする固定ライブラリではなく、実行時に `.clap`（共有ライブラリ）をスキャンして `dlopen` し、`clap_entry` シンボルから `get_factory` → `create_plugin` → 各種 extension struct（関数ポインタテーブル）を動的取得する。
   - TriadScript の `declare module "c:<pkg>:<header>"` は **`pkg-config` + 静的ヘッダ名指定によるコンパイル時バインディング**を前提としており、任意の共有ライブラリを後から動的に開いて関数ポインタ配列を解釈する用途には向かない。
2. **双方向・マルチスレッドの巨大な C vtable 群**:
   - CLAP はホスト側が `clap_host_t`（`request_restart`, `request_process`, `get_extension` 等）、`clap_host_timer_support_t`、`clap_host_posix_fd_support_t`、`clap_host_gui_t`、`clap_host_state_t` などの関数ポインタ入り構造体をプラグインへ渡し、逆にプラグイン側からは `process`（音声バッファ配列のポインタ配列 `float**`＋`clap_input_events_t`/`clap_output_events_t` vtable）を呼び出す。
   - [packages/compiler/src/cdecl.ts](../packages/compiler/src/cdecl.ts#L300-L332) では `cfn` や `Ptr` はサポートされるものの、数十個に及ぶネストした `CStruct` 関数ポインタテーブル、`void*` 多用、メインスレッド（GUI/タイマー/fd ポーリング）とオーディオスレッドの分離を `*.c.d.ts` + `"use unsafe"` だけで手書きするのは極めて冗長かつ壊れやすい。
3. **現実的な設計解（もし TriadScript で CLAP に対応するなら）**:
   - Zig/C の薄く安全なシムライブラリ（例: `libtriad_clap_host.so`）を切り出し、TriadScript の `*.c.d.ts` には **「プラグイン走査・インスタンス生成・ノート/パラメータ投入・固定長ステレオバッファへの `process(handle, inOutPtr, frames)`・状態バイト列保存/復元」というフラットで安全な C API だけ** を公開する境界設計が最も実用的。

---

## 5. TriadScript の強みが活きた点 & 改善優先度リスト

### 強く効いた点
- **音声エンジン移植の安全性**: `"use rt"` により、オーディオコールバック（`renderMicrodaw`）からヒープ確保・再帰・`Capability` 混入をコンパイル時に完全排除でき、`t.withAllocBudget(0, ...)` と `--backend=both` で **同じ TS ソースがそのまま C（Node-API/SDL3）と Wasm（Browser/AudioWorklet）の両方で同一動作** した。
- **AI・人間双方の保守性**: `.ts` 統一のおかげで標準 `tsc --noEmit` と `triad check` が同じファイルを検査でき、`.microdaw` パーサの `Result<T, E>` + `E2015`（未使用 `Result` 検出）がエラー処理漏れを自然に防いだ。
- **SMT 証明の実用価値**: `pitch.ts` の `gcdU64` のような境界条件の思い違いを Z3 が即座に反例モデル付きで指摘してくれた。

### 優先度付き改善候補（今回の実運用で得た知見）
1. **[P0 / バグ修正・対応 & 実地検証済み] `build-node.ts` / `build-browser.ts` の `@kw4r3n/triad-*` 解決起点**: `resolveBuiltTriadPackageEntry`（`build-common.ts`）+ `resolveExternalPackageEntry(..., fallbackFromDir)`（`pkg-resolve.ts`）で `args.resolveDir` 起点から探索し `rootDir` へフォールバックするよう修正済み。`0.20261201.2` で `@kw4r3n/triad-sdl` 直接依存なしの外部 pnpm 環境から通過を確認した。
2. **[P1 / ドキュメント・対応済み] GitHub Packages 認証手順の追記**: `README.md` の外部導入節に `~/.npmrc` への `//npm.pkg.github.com/:_authToken=...`（`read:packages`）設定例と `triad init` の既存ファイルスキップ仕様を追記済み。
3. **[P2 / ライブラリ拡張] `@kw4r3n/triad-sdl` のデスクトップ UI 基本機能**: ウィンドウリサイズ（`SDL_WINDOW_RESIZABLE` + `resize` イベント）、フォント描画/計測（`SDL3_ttf` またはテクスチャアトラス）、クリップボードを整備すれば、Browser ではなくネイティブデスクトップアプリとしての表現幅が大きく広がる。
4. **[P2 / DX] ブラウザビルド向け COOP/COEP 付き簡易プレビューコマンド（または案内）**: `triad build --target=browser` 後の `dist-web/` をワンコマンドで開ける COOP/COEP 付きローカルサーバー（あるいは docs への明記）があると外部ユーザーがすぐ試せる。
5. **[P2 / 言語・証明エルゴノミクス] 固定長インライン配列または構造化バッファの扱い改善**: `FixedArray<T, N>` 見送り後の代替として、`"use rt"` 内で複数 `Vec` の同一長不変条件や `OwnedStruct` 内固定容量バッファを簡潔に書けるイディオム（またはヘルパ）を `AI-GUIDE.md` に整理すると DSP 記述性が上がる。

---

## 6. Slice 2 追記（音律＆時間マップ: `tempo` / `meter` / `shift` / 曲中 `edo` / `.scl`）

追加で Microdaw の受入楽曲 `comma-drift.microdaw`（`otonal.scl` 使用）および `prism.microdaw`（`prism-11.scl` 使用）まで対応させた際の知見をまとめる。

- **実装と検証結果**:
  - `pitch.ts` に 13-limit 指数表現 `Exps`・`expsOf`・`edoVal`・`tonicCentsEdo`・二分探索スナップ `snapTableCents` を `"use rt"` で追加し、**全 20 関数・92 VC を `triad prove --strict` で完全証明（`proved=92 failed=0 unknown=0 timeout=0`）** できた。
  - `scl.ts`（Scala `.scl` パーサ）と `song.ts`（`Timeline` / `Tuning` マップ・`--from`/`--to` レンジ切り出し）を追加し、`triad test --backend=both --all` で **10 passed, 0 failed**、`comma-drift.microdaw`（407 イベント / `84-112` BPM / `7/8` 変拍子 / コンマドリフト / `31-EDO` / `otonal.scl`）と `prism.microdaw`（1,121 イベント）の検査・WAV レンダリング・Browser/AudioWorklet での楽曲切替とリアルタイム再生（`Audio 48000Hz`）まで確認済み。
- **新たに観察した設計・言語上のポイント**:
  1. **`i32(Math.floor(...))` と固定小数点 `u64`**: `edoVal` を浮動小数 `i32(Math.floor(n * LOG2_P + 0.5))` で書くと Z3 の `T003`（`i32(float)` 整数性・範囲チェック）で `unknown` になったが、Q30 固定小数点の `u64` 除算へ書き換えたところ即座に全証明できた。SMT 証明を通したい整数テーブル計算では固定小数点整数演算との相性が非常に良い。
  2. **`managed` 層での `RingTx` スワップ（`E3007` / `E3003`）**: WebView 側で曲切替時に `RingTx<EngineCmd>` を入れ替える際、`RingTx` を `{ tx, stream }` のようなオブジェクトへ格納すると `E3007`、クロージャで捕捉すると `E3007`、`bundle.tx` の個別アクセスは `E3003` になる。ループ直下のローカル変数に置き、分割代入 `const { tx, state } = ...` で移動するパターンで綺麗に書けた。
  3. **`managed` のデフォルト引数 `= new Map()`（`E1004`）**: 型注釈があっても `= new Map()` のように型引数なしだと外部 `any` 流入 `E1004` になるため `= new Map<K, V>()` の明示が必要だった（本報告後に [overlay-any.ts](../packages/compiler/src/overlay-any.ts) で文脈型に `any` を含まない引数なし標準 `new Map()` を許容するよう修正済み）。
