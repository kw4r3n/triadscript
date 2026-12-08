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
- [README.md](../README.md#install-from-github-packages) の外部プロジェクト導入手順にはプロジェクト `.npmrc` への `@kw4r3n:registry=https://npm.pkg.github.com` しか書かれていなかったが、GitHub Packages は public パッケージのメタデータ取得でも `_authToken`（`read:packages`）が必須であり、未設定のまま `pnpm add @kw4r3n/triad-core` を実行すると **401 Unauthorized** になる。
- `~/.npmrc` に `//npm.pkg.github.com/:_authToken=...` が必要である点を README に明記すべき（本報告後に README へ追記済み）。

### 1.2 pnpm v12 のビルドスクリプト承認と公開猶予設定
- 外部で `pnpm add -D @kw4r3n/triad-compiler` を実行すると、`esbuild@0.28.2` のポストインストールスクリプトに対して `ERR_PNPM_IGNORED_BUILDS` で一度失敗する（[README.md](../README.md#install-from-github-packages) の注記どおり `pnpm-workspace.yaml` の `allowBuilds: { esbuild: true }` へ書き換え＋再 `pnpm install` が必要）。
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
- `triad init --mcp` は既に `package.json` / `.npmrc` が存在するとスキップするため、`pnpm add` 後に実行すると `package.json` の `scripts` が追加されない（先発で `triad init` してから `pnpm add` するか、`--force` を付ける前提の設計）。また `tsconfig.json` の `include` が `["./*.ts", "./*.c.d.ts"]` 固定なため、ファイルをサブディレクトリ（例: `src/*.ts`）に分けたい場合は手動で `tsconfig.json` を書き換える必要がある（後続改善で対応済み: `triad init` は `include: ["./**/*.ts", "./**/*.c.d.ts"]` を出力するよう更新済み）。

---

## 2. 言語・型・3 層設計（`managed` / `strict` / `rt`）で書きづらかった点

### 2.1 `FixedArray<T, N>` 不在による `"use rt"` バッファ取り回し
- Microdaw の Zig 版では `voices: [256]Voice` や `delay: [2][240]f32` を値型固定長配列として `Engine` 構造体へ埋め込めるが、TriadScript では `FixedArray<T, N>` / `SmallVec<T, N>` が Stage 5 で見送られている（[docs/AI-GUIDE.md](AI-GUIDE.md#anti-hallucination-checklist-features-that-do-not-exist)）。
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
  1. 外部ヘルパー `releaseAllVoices(state)` をループ内で呼ぶと、`Mut<OwnedStruct<EngineState>>` 越しに他のフィールド（`voiceCount` や `limR.length`）が不変である事後条件を Z3 に伝えにくい（後続改善で対応済み: `prove-loop.ts` にフィールド単位の部分 havoc を追加）。
  2. 多重ネストループ内での複数 `Vec` 境界（`voices`, `parts`, `events`, `limR`, `limH`, `limDelayL`, `limDelayR`）を 1 関数の VC にまとめるとソルバが `unknown` になりやすい。
  - 実務上の落とし所としては、**数学・境界の要所（`pitch.ts` や `writeFrameOut` 等）を小関数に切って `prove --strict` を通し、巨大な統合オーディオコールバックは `t.withAllocBudget(0, ...)` + `triad test --backend=both` + `triad build --release` で検証する**運用が現実的だった。

---

## 3. SDL3 GUI（`@kw4r3n/triad-display/sdl` / `@kw4r3n/triad-sdl`）の限界と WebView 比較

オリジナルの `microdaw/src/main.zig`（15,492 行）は SDL3 + SDL3_ttf で全 UI を自前描画しているが、現行の `@kw4r3n/triad-display` / `@kw4r3n/triad-sdl`（[packages/sdl/src/addon-c.ts](../packages/sdl/src/addon-c.ts)）をそのまま使って同等のデスクトップ GUI を書くことには明確な上限がある。

| 機能 | オリジナル `microdaw`（Zig + SDL3） | 現行 `@kw4r3n/triad-sdl`（[addon-c.ts](../packages/sdl/src/addon-c.ts)） | 影響 |
| :--- | :--- | :--- | :--- |
| **ウィンドウリサイズ** | 最小 `640×360` で動的リサイズ対応 | `SDL_CreateWindowAndRenderer(..., 0u, ...)` でリサイズ不可、`resize` イベントも未公開（後続改善で対応済み: `fe76d48` にて `@kw4r3n/triad-sdl` / `@kw4r3n/triad-display` に `resizable` / `resize` を実装、`@kw4r3n/triad-sdl/native` も追加） | レイアウトが初期サイズ固定になる |
| **フォント描画** | `SDL3_ttf`（`NotoSansMono-Regular.ttf` 13px）＋文字幅計測 | `SDL_RenderDebugText` のみ（8×8 固定ビットマップ、ASCII のみ、計測 API なし） | 日本語・比率分数・高密度ピアノロールの視認性・レイアウト計算が厳しい |
| **クリップボード** | `SDL_SetClipboardText` / `GetClipboardText` で `note` テキストコピー | 未公開（後続改善で対応済み: `fe76d48` にて `@kw4r3n/triad-sdl` / `@kw4r3n/triad-display` に実装） | DAW のクリップボード連携不可 |
| **ベクタ図形** | 三角形（再生/前後/ピッカー矢印）、任意多角形 | `fillRect` / `strokeRect` / `drawLine` / `blitRgba` のみ | トランスポートアイコンや複雑なカーブ描画を線分分解か RGBA ブリットで代替する必要がある |
| **イベント種別** | テキスト入力（`SDL_EVENT_TEXT_INPUT`）、ウィンドウフォーカス等 | `pointerDown/Move/Up`, `wheel`, `keyDown/Up`, `close`（後続改善で対応済み: `fe76d48` にて `textInput` を実装） | 数値入力・日本語 IME 入力が組めない |

### WebView / Browser UI との比較
- 同じ `song.ts` + `dsp.ts` エンジンを `@kw4r3n/triad-display/web` + `@kw4r3n/triad-audio/web` に繋いだ `web-main.ts` は、`triad build --target=browser --mode=app` でそのまま Wasm + AudioWorklet アプリとしてビルドでき、実ブラウザ上でも `Audio 48000Hz` の AudioWorklet 駆動・Canvas 2D ピアノロール・シーク・一時停止がエラーなしで動作した。
- **ブラウザ配信時の必須条件（COOP/COEP）**: `dist-web/` の `Ring<T>` / `AudioWorklet` は `SharedArrayBuffer` に依存するため、`Cross-Origin-Opener-Policy: same-origin` と `Cross-Origin-Embedder-Policy: require-corp` ヘッダを付与する HTTP サーバーが必要（`file://` 直開きや通常の静的サーバーでは `crossOriginIsolated` にならず動作しない）。現状 `triad` CLI には COOP/COEP 付きの簡易プレビューサーバー（`triad preview` 相当）が無いため、外部プロジェクト側で `serve-web.mjs` のような薄い静的サーバーを用意する必要があった（後続改善で対応済み: `6f90cd1` にて `triad preview` を実装）。
- 現時点の TriadScript で本格的な DAW UI を組むなら、以下の 2 択になる:
  1. **WebView / Browser UI 方式（推奨・即戦力）**: コア DSP（`dsp.ts`）と理論演算（`pitch.ts`）を `"use rt"` で書いて Wasm AudioWorklet に載せ、UI 側は Browser / WebView（Canvas 2D や標準 DOM / Web フロントエンド、あるいは Node 側 `@kw4r3n/triad-std` HTTP サーバー＋ローカル WebView）に任せる。
  2. **`@kw4r3n/triad-sdl` 拡張方式**: ネイティブ SDL3 ウィンドウ単体にこだわるなら、`@kw4r3n/triad-sdl` に `SDL_WINDOW_RESIZABLE` + `resize` イベント、`SDL3_ttf`（`drawText` フォント指定＋`measureText`）、クリップボード API、`fillTriangle` 等を追加する必要がある（あるいは `*.c.d.ts` + `"use unsafe"` で直接 SDL3/SDL3_ttf を呼ぶ）。

---

## 4. CLAP プラグインホスティングの壁

オリジナルの `microdaw/src/clap.zig`（1,224 行）を TriadScript へそのまま移植しようとすると、現行の C FFI 設計（[packages/compiler/src/cdecl.ts](../packages/compiler/src/cdecl.ts)、[docs/AI-GUIDE.md](AI-GUIDE.md#45-c-ffi--use-unsafe---backendc-only)）との間に大きなギャップがある。

1. **動的ロード（`dlopen` / `dlsym`）前提のプラグインアーキテクチャ**:
   - CLAP はコンパイル時にリンクする固定ライブラリではなく、実行時に `.clap`（共有ライブラリ）をスキャンして `dlopen` し、`clap_entry` シンボルから `get_factory` → `create_plugin` → 各種 extension struct（関数ポインタテーブル）を動的取得する。
   - TriadScript の `declare module "c:<pkg>:<header>"` は **`pkg-config` + 静的ヘッダ名指定によるコンパイル時バインディング**を前提としており、任意の共有ライブラリを後から動的に開いて関数ポインタ配列を解釈する用途には向かない（後続改善で `84fb03f` にて `c:local:...` によるローカル C ヘッダ参照を追加したが、動的 `dlopen` / CLAP ホスティングに関する本結論は変わらない）。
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
3. **[P2 / ライブラリ拡張] `@kw4r3n/triad-sdl` のデスクトップ UI 基本機能**: ウィンドウリサイズ（`SDL_WINDOW_RESIZABLE` + `resize` イベント）、フォント描画/計測（`SDL3_ttf` またはテクスチャアトラス）、クリップボードを整備すれば、Browser ではなくネイティブデスクトップアプリとしての表現幅が大きく広がる（後続改善で一部対応済み: `fe76d48` にて `@kw4r3n/triad-sdl` / `@kw4r3n/triad-display` に `resizable` / `resize`・クリップボード・`textInput` を実装し、スタンドアロン `@kw4r3n/triad-sdl/native` も追加）。
4. **[P2 / DX] ブラウザビルド向け COOP/COEP 付き簡易プレビューコマンド（または案内）**: `triad build --target=browser` 後の `dist-web/` をワンコマンドで開ける COOP/COEP 付きローカルサーバー（あるいは docs への明記）があると外部ユーザーがすぐ試せる（後続改善で対応済み: `6f90cd1` にて `triad preview` を実装）。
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

---

## 7. Slice 3 追記（パート別ステレオバス＋内蔵インサート FX: `eq` / `delay` / `reverb`）

パートごとのステレオバスと直列インサート FX（4 バンド biquad `eq`・テンポ同期 `delay`・Freeverb `reverb`）をゼロアロケーション `"use rt"` で実装し、`comma-drift.microdaw`（6 FX）および 9 パート構成の `prism.microdaw`（16 FX）で検証した知見をまとめる。

- **実装と検証結果**:
  - [fx.ts](../../microdaw-ts/fx.ts) でフラットスラブ `Vec` プール＋`Copy` メタデータ（`EqBand` / `DelayState` / `ReverbState` / `CombMeta` / `ApMeta`）によるステートフル DSP を実装し、**全 14 関数・154 VC を `triad prove --strict` で完全証明（`proved=154 failed=0 unknown=0 timeout=0`）** できた。
  - [dsp.ts](../../microdaw-ts/dsp.ts) を 512 フレームチャンク単位のパート別ステレオバス処理＋テンポ同期ディレイ＋`fxBypass` コマンド対応へ拡張し、`triad test --backend=both --all` で **14 passed, 0 failed**、`comma-drift.microdaw`（`peak=-16.32dBFS`）と `prism.microdaw`（9 パート / 16 FX / `peak=-19.15dBFS`）の WAV レンダリング、`310 checks eliminated` の Node / Browser リリースビルド、および実ブラウザ上での `Audio 48000Hz` 再生＋`FX` バイパス切替までエラーゼロで通過した。
- **新たに観察した設計・言語上のポイント**:
  1. **フラットスラブ `Vec` プールが `FixedArray` 不在の有力パターンになる**: `Vec` 要素は `Native & Copy` 限定のためネストした `Vec<Vec<f32>>` は持てないが、全ディレイ線／コムフィルタ／オールパスを 1 本の `Vec<f32>` スラブに詰め、`offset`/`len`/`pos` の `Copy` メタデータで参照する構造にすると、`"use rt"` 側が複数 `Mut<Vec<...>>` 引数でも `E3005` 借用競合なしで素直に書け、かつ `triad prove --strict` でも 100% 境界証明できた。
  2. **Wasm 線形メモリと複数パート FX のスケーリング**: 9 パート・16 インサート FX（Delay 3 基＋Freeverb 4 基＋EQ 9 基）の `prism.microdaw` でも Wasm 側で OOM（`T006`）を起こさず、`t.withAllocBudget(0, ...)` および `AudioWorklet` で安定動作した。ただし、事前確保時に `delay` バッファ長を楽曲内の最遅テンポ（`slowestBpm`）に合わせて切り詰める工夫（固定最大 288,000 サンプルを全ディレイ分確保しない）は Wasm 側のメモリ節約に効いている。
  3. **`managed` テストからの `Vec` 生成（`E4001` / `E4002`）**: テストから `"use rt"` FX を単体検証する際、`Vec.create` は `"use owned"` 関数内に閉じる必要があり（`E4001`）、かつ `strict` 層では `using` ではなく自動平坦 Drop に任せる必要がある（`E4002`）。
  4. **未着手の残範囲**: CLAP プラグインホスティングと GUI 上でのノート直接編集機能は今回の縦切り対象外としている。

---

## 8. Slice 4 追記（`auto` オートメーションカーブ・`prism.microdaw` 警告ゼロ達成）

Microdaw の時間補間オートメーション（`master gain`、`part vol`/`pan`、`fx eq` 全 8 パラメータ、`fx delay time/fb/mix`、`fx reverb size/damp/mix`）を 240 フレームブロックグリッド上でゼロアロケーション `"use rt"` 実装し、`prism.microdaw`（全 14 本の `auto` カーブ）と `comma-drift.microdaw`（非 CLAP 機能フルパリティ）を検証した知見をまとめる。

- **実装と検証結果**:
  - [auto.ts](../../microdaw-ts/auto.ts) にフラットスラブ `Vec<AutoCurve>` + `Vec<AutoPoint>` と `"use rt"` 二分探索補間 `evalCurve`（線形／対数補間・同フレームジャンプ対応・クランプ）および `dbToLinear` を実装し、**全 4 関数・29 VC を `triad prove --strict` で完全証明**した。また `Empty` な `emptyEqBand`/`designEqBand` の `"use rt"` 化と `EqState`・`DelayState`・`ReverbState` のカーブランプ対応を行った [fx.ts](../../microdaw-ts/fx.ts) も含め、`pitch.ts` + `fx.ts` + `auto.ts` 合計 **41 関数・288 VC（`proved=288 failed=0 unknown=0 timeout=0`）** を完全証明できた。
  - [dsp.ts](../../microdaw-ts/dsp.ts) のブロック単位を `AUTO_GRID = 240` フレーム（5ms）へ揃え、パート別の `partRamp` スラブとマスターゲイン・各インサート FX のブロック内線形ランプを `"use rt"` で評価するようにした（EQ はカーブ指定バンドを 0 dB でも `on` 維持して `z0..z1` 状態を保持し再設計）。
  - [song.ts](../../microdaw-ts/song.ts) でオーナー文脈・所有行との競合・範囲（`lowcut` の `0` 禁止や対数指定を含む）・時刻ソート・曲長延長・`--from`/`--to` スライス時の起点分割＋**テンポ変化境界でのノット合成**（ビート空間の線形/対数補間をフレーム空間で歪めないための前計算）を実装した。また `comma-drift.microdaw` の CLAP パラメータ ID（`849359077` 等 u32 ID、および `clap` パート直下の数値 ID）も警告つきバイパスとして受理するようにした。
  - 検証結果：`tsc --noEmit` 0 エラー、`triad check` 11 ファイル全通過、`triad test --backend=both --all` で **17 passed, 0 failed**（C / Wasm 両系統）、`triad run main.ts -- --check examples/prism.microdaw` は **警告 0 件**（`bpm=72-112 ... parts=9 fx=16 autos=14 clips=38 places=224 events=1121 beats=183.00 duration=112.02s`）、WAV レンダーは `peak=-4.09dBFS`、Node / Browser リリースビルドで **389 checks eliminated**、実ブラウザ（`http://127.0.0.1:4173/`）で `PRISM` 選択と `drift`（`7/8` `22EDO+273c`）／`lantern`（`6/8` `prism-11.scl`）再生・シークをコンソール／ページエラー 0 件で確認した。
- **新たに観察した設計・言語上のポイント**:
  1. **対数補間（`pow`）と `triad prove --strict` の分離設計**: `evalCurve` 内の配列境界と二分探索インデックス不変条件（`invariant(lo <= hi)` 等）は Z3 が完全に証明する一方、`pow(vb / va, u)` のような非線形超越関数自体は安全性 VC（ゼロ除算／配列外／整数オーバーフロー）へ影響しないため、`evalCurve` のような制御信号補間も `"use rt"` に素直に載せて全 VC 証明を保てた。
  2. **テンポマップ変更点を跨ぐオートメーションの扱い**: DSP エンジン側はフレーム軸のみで補間するため、ビート単位で定義された `auto` カーブが `tempo` 境界を跨ぐ場合は、`buildEngineFromSong`（`managed` 側）であらかじめテンポ境界フレームのノット点を合成して `Vec<AutoPoint>` に積む構成がシンプルで、`"use rt"` 側の二分探索を一切複雑化せずに済んだ。
  3. **型検査／コンパイラ摩擦の解消**: 前節までで解消した `new Map()`（`E1004`）に加え、Slice 4 全体ではコンパイラ・型検査側の新たなブロッカーには一切遭遇せず、既存パターン（フラットスラブ `Vec`・`E3003` 分割代入）のまま順調に完結できた。

---

## 9. Slice 5 追記（`dsp.ts` 完全 SMT 証明・`--release --strict`・`Spawn` 並列レンダー・`triad mutate` 検証）

TriadScript の未検証コア機能であった **オーディオカーネル本体の完全 SMT 証明**（`triad prove --strict dsp.ts` と `--release --strict` ビルド）、**`host.spawn.isolateWithAlloc` 並列ワーカーレンダー**、および **変異テスト (`triad mutate --all --fail-on-survived`)** を実アプリ規模で検証した結果をまとめる。

- **実装と検証結果**:
  - **`dsp.ts` の 100% `triad prove --strict` 証明達成**: [auto.ts](../../microdaw-ts/auto.ts) へ純整数補間 `evalCurveU32`（固定範囲クランプ＋丸め除算）を追加し、[dsp.ts](../../microdaw-ts/dsp.ts) の `delay time` フレーム換算から `u32(Math.round(float))`（`T003` 未モデル化）を除去、さらに `while` 内の `break` をブールフラグ制御へ置き換えてリミッタ段を `stepLimiter`（`Mut<Slice<...>>` 引数＋`ensures`）へ抽出したことで、**`pitch.ts`・`fx.ts`・`auto.ts`・`dsp.ts` の全 4 ファイル 74 関数・527 VC を `proved=527 failed=0 unknown=0 timeout=0` で完全証明**した。これにより `--release --strict` ビルドでも `node/c`・`browser/wasm` 双方で **467 checks eliminated** が通過した。
  - **`host.spawn.isolateWithAlloc` 並列ステムレンダー ([render.ts](../../microdaw-ts/render.ts) / [main.ts](../../microdaw-ts/main.ts))**: アクティブなパートごとにアイソレートワーカーを起動して `bypassLimiter=true` でステレオステムを描画・加算し、`applyMasterState` でマスタゲインカーブ＋リミッタを通す `--jobs=<1..16>` を実装した。`createFakeSpawn()` テスト（`triad test --backend=both --all` **18 passed, 0 failed**）および実 CLI（`--from 0 --to 16 --jobs=1` vs `--jobs=4`）で **`2167676 bytes`・`peak=-11.82dBFS`・最大差分 1 LSB (`diffs=66`)** を確認した。
  - **変異テスト ([mutate.test.ts](../../microdaw-ts/mutate.test.ts))**: `triad mutate --all --fail-on-survived mutate.test.ts` を [wav.ts](../../microdaw-ts/wav.ts) と [scl.ts](../../microdaw-ts/scl.ts) に対して実行し、`scl.ts` の到達不能デッドコード（`if (lo > n) best = n;`）を発見・削除し、`5/4` 分数入力や `1e2/2`・非 `0` 開始ステップ・`0.75` クランプ検査を追加。最終的に **`killed=177 survived=0 timeout=4 total=181 score=100%`** で終了コード `0` を達成した。
- **新たに観察したコンパイラバグ・設計知見**:
  1. **`triad mutate --all` が `node_modules` 内パッケージ（`detmath.ts`）まで変異対象に含めてハングする問題**（後続改善で対応済み: [§13](#13-phase-c-追記コンパイラ側不具合-2-件の修正回帰テスト実アプリ再検証) を参照）: `collectLocalTsGraphs`（[test-runner.ts](../packages/compiler/src/test-runner.ts#L350-L362)）は `@kw4r3n/triad-std/detmath` の実体（1,123 行の `"use rt"` ファイル）を TU コンパイル用に `entryGraphs` へ追加し、`mutate.ts` 側の `--all` ターゲット収集が `node_modules` を除外していない。その結果、`detmath` を import する `pitch.ts` / `auto.ts` 等に対して `triad mutate --all` を走らせるとライブラリ本体まで変異・Witness 探索が走り、119% CPU / 約 6.3 GB RAM を消費して 60 秒超でも完了しなかった（一方、`detmath` 非依存の `wav.ts` / `scl.ts` に対する `--all` 実行は約 2 秒で完了）。外部ユーザー目線では `mutate --all` は `node_modules` 配下をターゲット除外すべき。
  2. **`while` 内 `break` と Z3 `T010` `havoced` 伝播**（後続改善で対応済み: `2f07087` にて `prove-loop.ts` のフィールド単位部分 havoc と `prove-smt-stmt.ts` のループ `break` 状態合流を追加）: `renderMicrodaw` のイベント走査ループに `if (...) break;` があると、ループ終了後の次ループの `invariant (entry)` で `state.cursor` / `state.events.length` が `UNKNOWN` になったが、`let scanningEvents = true` による条件制御へ変えただけで即座に 135 VC すべてが証明された。
  3. **`Port<S, R>` の所有配列制約 (`E3007`) 回避パターン**: `Port` は所有ハンドルであり配列やオブジェクトへ保持すると `E3007` になるが、`async function runStemTask(...): Promise<StemWorkResult>` の内部ローカル `using port = spawn.isolateWithAlloc(...)` へ閉じ込めて `Promise.all` で並列待ち受けするパターンにすると、並列バッチ処理が極めて簡潔に書ける。

---

## 10. Slice 6 追記（コメント保持ラウンドトリップ編集・CLI `--fmt`・インタラクティブ WebView DAW）

Microdaw の双方向ワークフロー（テキスト記述 `.microdaw` のコメント／並び順を壊さずに編集・再直列化し、GUI 操作から即座にエンジンを再構築するインタラクティブ DAW）を [song-edit.ts](../../microdaw-ts/song-edit.ts)・[main.ts](../../microdaw-ts/main.ts)・[web-main.ts](../../microdaw-ts/web-main.ts) に実装し、全検証ゲートと実ブラウザで動作確認した結果をまとめる。

- **実装と検証結果**:
  - **コメント／順序保持ライン編集 ([song-edit.ts](../../microdaw-ts/song-edit.ts))**: 巨大な具象構文木（AST + Trivia）を持たず、元ソースの行配列に対する最小局所編集として `normalizeSongText`・`togglePartFlag`（行末 `# ...` コメントを保った `mute`/`solo` トグル）・`toggleNoteAtSongTick`（スナップ・逆移調・ビート順挿入／削除）・`formatBeats`（整数 / 3 桁小数 / 既約分数）・純イミュータブル `EditHistory`（最大 64 段 Undo/Redo）を実装し、全操作直後に `parseMicrodaw` で妥当性検証する構造にした。
  - **CLI `--fmt` ([main.ts](../../microdaw-ts/main.ts))**: `triad run main.ts -- --fmt examples/prism.microdaw` で `lines=686 comments=67 events=1121 (round-trip ok)` を確認し、`-o` 出力ファイルとの `diff -u` 差分ゼロおよび `--check` の警告 0 件通過を確認した。
  - **インタラクティブ WebView DAW ([web-main.ts](../../microdaw-ts/web-main.ts))**: ツールバーへ `EDIT`（アンバー強調）・`UNDO`・`REDO` を追加し、新設した `PARTS` ストリップから各パートの `Mute`（左クリック）・`Solo`（`S` ボタン / 右クリック）を切り替え、`EDIT` モード時のグリッドクリックでノート追加／削除、`Ctrl+Z`/`Ctrl+Y`（または `U` ボタン）で履歴操作を行い、`AudioWorklet` ストリームを現在再生位置・再生状態を維持したままライブ再構築できるようにした。
  - **全体検証**:
    - `pnpm run typecheck` (`tsc --noEmit`): 0 エラー
    - `pnpm run check` (14 ファイル): 0 エラー
    - `pnpm run test` (`triad test --backend=both --all test.ts`): **19 passed, 0 failed**
    - `pnpm run prove` (`pitch.ts`, `fx.ts`, `auto.ts`, `dsp.ts`): **74 関数・527 VC (`proved=527 failed=0 unknown=0 timeout=0`)**
    - `pnpm run mutate` (`--all --fail-on-survived mutate.test.ts`): **`killed=177 survived=0 timeout=4 total=181 score=100%`**
    - `pnpm run build:node` / `pnpm run build:web` (`--release --strict`): 両系統 **467 checks eliminated**
    - **実ブラウザ検証** (`http://127.0.0.1:4173/`): `EDIT` オン → `15/8 @ pad-a` ノート挿入 → `PARTS` の `bass` Mute → `UNDO`/`REDO` → `PLAY` によるライブ再構築後 `AudioWorklet` 再生（`96bpm 4/4 JI B1.5 0.9/30.6s Audio 48000Hz`）まで、コンソールエラー・ページエラーともに 0 件で動作を確認。
- **新たに観察した設計知見と全 Slice 総括**:
  1. **UI イベントループでの `RingTx` 再利用とクロージャ捕捉 (`E3007`)**: `applySeekAtX` のようなループ内ローカルヘルパーが所有変数 `activeTx` を捕捉すると `E3007` でコンパイルエラーになる。計算だけを行う純ヘルパー `computeSeekFrame` を返し、`activeTx.push(...)` はループ直下に残す設計にすると所有検査と素直に噛み合う。
  2. **前節までのコンパイラ改善効果**: Slice 2 で報告・修正された `= new Map()`（`E1004`）解消後、Slice 4〜6 を通じて `managed` 層の型・所有検査で理不尽な詰まりは発生せず、`DisplayEvent.button` / `ctrl` / `shift` や `AudioWorklet` 再オープンを含めて外部パッケージ（`@kw4r3n/triad-*@0.20261201.2`）のみで実用 DAW を組み上げられた。一方で 9 節で記録した `triad mutate --all` の `node_modules`（`detmath.ts`）混入バグのみがコンパイラ側の残課題として特定された（後続改善で対応済み: [§13](#13-phase-c-追記コンパイラ側不具合-2-件の修正回帰テスト実アプリ再検証) を参照）。

---

## 11. Slice 7 追記（Linux ネイティブデスクトップ DAW アプリ化: `SDL3` + Web 共通コア + 保存・ホットリロード）

WebView 版のインタラクティブ DAW UI をプラットフォーム中立な capability 注入コア [daw-ui.ts](../../microdaw-ts/daw-ui.ts) へ抽出し、Linux ネイティブデスクトップバックエンド（`@kw4r3n/triad-display/sdl` + `@kw4r3n/triad-audio/sdl` + `@kw4r3n/triad-std/node`）によるスタンドアロンデスクトップアプリ化（`dist-desktop/`・ランチャ・`.desktop`・CLI `--gui`）とディスク保存／外部変更ホットリロードを実装した結果をまとめる。

- **実装と検証結果**:
  - **UI コア共有 ([daw-ui.ts](../../microdaw-ts/daw-ui.ts) / [web-main.ts](../../microdaw-ts/web-main.ts) / [desktop-main.ts](../../microdaw-ts/desktop-main.ts))**: UI 側を `Display` / `Audio` / `Clock` / `Log` / `Alloc` ＋任意の `SongFileAdapter` のみに依存させ、`web-main.ts`（Browser Canvas2D + `AudioWorklet`）と `desktop-main.ts`（Linux ネイティブ `SDL3` ウィンドウ + SDL3 オーディオスレッド）が完全に同一の DAW UI・ピアノロール・Undo/Redo・ライブ再構築コードを実行する構成にした。
  - **ディスク原子的保存 & 外部ホットリロード ([daw-ui.ts](../../microdaw-ts/daw-ui.ts))**: `fs.writeTextAtomic` による保存（`SAVE` ボタン / `Ctrl+S`、未保存時 `SAVE*`・`*` 表示、内蔵プリセット切替時は誤上書き防止で `editingDiskFile=false`）と、500ms 間隔の `fs.stat` (`mtimeMs`) 監視による外部変更自動リロード（未保存編集あり時は自動上書きせず警告バナー表示＋`Ctrl+R` 手動リロード）、`Ctrl+Q` 終了、`--gui`（[main.ts](../../microdaw-ts/main.ts)）を実装した。
  - **スタンドアロンデスクトップビルドと配布形態 ([package.json](../../microdaw-ts/package.json) / [microdaw-desktop](../../microdaw-ts/microdaw-desktop) / [microdaw-ts.desktop](../../microdaw-ts/microdaw-ts.desktop))**: `triad build --target=node --mode=app --release --strict -o dist-desktop desktop-main.ts` でビルドし、FreeDesktop `.desktop` エントリも検証済み（`desktop-file-validate` 通過）。`@kw4r3n/triad-sdl` が内部 C ソース（[addon-c.ts](../packages/sdl/src/addon-c.ts)）を埋め込み済みかつ初回 `~/.cache/triad-sdl/` でキャッシュ構築済みのため、追加ネイティブビルド設定なしで動作した。
  - **全体検証**:
    - `pnpm run typecheck` (`tsc --noEmit`): 0 エラー
    - `pnpm run check` (16 ファイル): 0 エラー
    - `pnpm run test` (`triad test --backend=both --all test.ts`): **20 passed, 0 failed**（`FakeDisplay` + `FakeAudio` + `FakeFs` による編集・原子的保存・`pollExternalChange`・終了の決定論テストを含む）
    - `pnpm run prove` (`pitch.ts`, `fx.ts`, `auto.ts`, `dsp.ts`): **74 関数・527 VC (`proved=527 failed=0 unknown=0 timeout=0`)**
    - `pnpm run mutate` (`--all --fail-on-survived mutate.test.ts`): **`killed=177 survived=0 timeout=4 total=181 score=100%`**
    - `pnpm run build:node` / `pnpm run build:web` / `pnpm run build:desktop` (`--release --strict`): 3 ターゲットすべて **467 checks eliminated**
    - **SDL3 ネイティブスモークテスト**: `SDL_VIDEODRIVER=offscreen SDL_AUDIODRIVER=dummy ./microdaw-desktop examples/prism.microdaw --max-frames=5`、`./microdaw-desktop --max-frames=3`、および `./dist-node/app.js --gui examples/prism.microdaw --max-frames=3` がすべて終了コード `0` で通過した。
- **新たに観察した設計知見**:
  1. **プラットフォーム中立モジュール境界と `triad test --backend=both`**: `FakeFs` を使うテスト (`test.ts`) は Wasm テストターゲットにもコンパイルされるため、`loadSongBundleFromFs` / `createDiskSongFileAdapter` を `desktop-main.ts`（`/sdl`・`/node` 依存）ではなくプラットフォーム中立な `daw-ui.ts` へ置くことで、Web ビルド隔離と `--backend=both` の両方を壊さずにテストできた。
  2. **`@kw4r3n/triad-display` / `@kw4r3n/triad-audio` 抽象の完成度**: `createWebDisplay` + `createWebAudio` から `createSdlDisplay` + `createSdlAudio` への差し替えだけで、`desktop-main.ts` 側はわずか百行程度の接続コードで Linux ネイティブアプリとしてそのまま起動でき、TriadScript の capability 抽象が外部プロジェクトでも意図通り機能することを確認できた。

---

## 12. Slice 8 追記（デスクトップ WebView DAW アプリ化: `WebKit2GTK 4.1` + `std.net.serve` + HTTP ファイルブリッジ）

SDL3 ネイティブ版に加え、ブラウザ向けビルド（`dist-web/` の Canvas2D + Wasm `AudioWorklet`）をそのままローカルデスクトップアプリウィンドウに包む **WebKit2GTK 4.1 ベースのデスクトップ WebView アプリ**（`microdaw-webview` / CLI `--webview`）を実装・検証した結果をまとめる。

- **アーキテクチャ構成**:
  - **バックエンドサーバー ([webview-main.ts](../../microdaw-ts/webview-main.ts) / [webview-api.ts](../../microdaw-ts/webview-api.ts))**: TriadScript 標準 capability（`std.net.serve` + `std.fs` + `std.random` + `std.proc`）で `127.0.0.1` エフェメラルポート上にローカル HTTP サーバーを起動し、`dist-web/` 配信と `/api/song`（`GET` / `PUT` 原子的保存）・`/api/scale`・`/api/song/poll`（500ms `mtimeMs` 外部変更検知）・`/api/quit` を提供する。パストラバーサル拒否、`cross-origin-opener-policy: same-origin` / `cross-origin-embedder-policy: require-corp` 付与、および起動時 `?token=...` 検証による `HttpOnly; SameSite=Strict` セッションクッキー＋ヘッダートークン二重認証を入れた。
  - **極小ネイティブ WebView ホスト ([webview-host.c](../../microdaw-ts/webview-host.c))**: GTK3 + `webkit2gtk-4.1` による約 125 行の C バイナリ（`1024x600` 固定・暗色背景 `#121216`・コンテキストメニュー抑止による右クリック `Solo` 対応・動的タイトル同期・`Ctrl+Q` / ウィンドウ閉鎖ハンドリング）。
  - **フロントエンド HTTP ブリッジ ([web-main.ts](../../microdaw-ts/web-main.ts) / [daw-ui.ts](../../microdaw-ts/daw-ui.ts))**: `SongFileAdapter` を同期／非同期両対応へ拡張し、`web-main.ts` 起動時に `GET /api/song` へプローブする。静的配信サーバー（`serve-web.mjs`）等では即座に内蔵プリセット（`DEMO` / `COMMA` / `PRISM`）へフォールバックし、WebView ホスト起動時のみディスク編集・`Ctrl+S` 保存・`.scl` 読込・外部変更ホットリロードを有効化する。
- **検証結果**:
  - `pnpm run typecheck` (`tsc --noEmit`): 0 エラー
  - `pnpm run check` (18 ファイル): 0 エラー
  - `pnpm run test` (`triad test --backend=both --all test.ts`): **21 passed, 0 failed**（`webview-api` の COOP/COEP ヘッダ・`Set-Cookie` / トークン認証・パストラバーサル拒否・`PUT` 原子的保存・外部更新ポーリングテストを含む）
  - `pnpm run prove`: **74 関数・527 VC (`proved=527 failed=0 unknown=0 timeout=0`)**
  - `pnpm run mutate`: **`killed=177 survived=0 timeout=4 total=181 score=100%`**
  - `pnpm run build:node` / `pnpm run build:desktop` / `pnpm run build:web` / `pnpm run build:webview` (`--release --strict` + `webview-host.c` コンパイル): 全ターゲット **467 checks eliminated** で成功、`desktop-file-validate ./microdaw-ts-webview.desktop` 0 エラー。
  - **実 WebKit2GTK 4.1 ウィンドウ実起動テスト**: `./microdaw-webview examples/prism.microdaw --auto-close-ms=2500` および `./dist-node/app.js --webview examples/prism.microdaw --auto-close-ms=2000` を実ディスプレイセッション上で実行し、双方とも `WEBVIEW_LOAD_FINISHED`、`WEBVIEW_TITLE: microdaw-ts — prism.microdaw`、および JS DOM プローブ `WEBVIEW_STATE: {"title":"microdaw-ts — prism.microdaw","canvas":"1024x600","appText":"","sab":true,"dispose":"symbol"}` を出力して終了コード `0` で正常終了した。
- **新たに観察した設計知見（SDL3 版との比較・`managed` 制約・ブラウザ互換バグ）**:
  1. **WebKit2GTK 4.1 での `SharedArrayBuffer` 有効化条件**: Linux の素の `webkit2gtk-4.1`（2.54.3）は COOP/COEP ヘッダだけでは `self.crossOriginIsolated === true` でも `SharedArrayBuffer` が `undefined` になり、起動環境に **`JSC_useSharedArrayBuffer=1`** を渡して `http://localhost:<port>/`（`127.0.0.1` ではなくセキュアコンテキスト扱いの `localhost`）から読み込むことで `SharedArrayBuffer` と共有 `WebAssembly.Memory` が同時に有効化された。
  2. **WebKit2GTK / Safari（JavaScriptCore）での `TypeError: Object not disposable` 問題**（後続改善で対応済み: [§13](#13-phase-c-追記コンパイラ側不具合-2-件の修正回帰テスト実アプリ再検証) を参照）: WebKit2GTK 4.1（Safari 605.1.15 系）では `Symbol.dispose` と `Symbol.asyncDispose` が未定義（`undefined`）であり、`await using` を含むコードおよび TriadScript コンパイラが生成する `__triad_nat_au0 = __using(..., { [Symbol.asyncDispose]() { ... } }, true)` がブラウザ実行時に `TypeError: Object not disposable` を投げて `#app` へ失敗表示する問題を確認した。`daw-ui.ts` から `await using _surfaceGuard` を除去しつつ [webview-api.ts](../../microdaw-ts/webview-api.ts) で `<head>` 先頭インラインスクリプトにより `Symbol.dispose` / `Symbol.asyncDispose` をポリフィルして解消した。根本対策としては TriadScript 側の `triad build --target=browser` が生成する `boot.js` / `index.html` で同ポリフィルを自動注入すべき。
  3. **`E5001` (`globalThis` 禁止) と `HttpOnly; SameSite=Strict` セッションクッキー**: 最初は `?token=...` を `web-main.ts` 側から `globalThis.location` で読む設計を試みたが TriadScript の `E5001` で抑止された。サーバー側で `GET /?token=...` を検証して `Set-Cookie: microdaw_tok=...; HttpOnly; SameSite=Strict; Path=/` を発行する設計へ切り替えた結果、`web-main.ts` 側の `globalThis` 参照自体が不要になり、よりクリーンで安全な実装になった。
  4. **SDL3 版 (`microdaw-desktop`) と WebView 版 (`microdaw-webview`) の使い分け**: UI コード（[daw-ui.ts](../../microdaw-ts/daw-ui.ts)）は完全に共通のままで、高リアルタイム性・低レイテンシ音声を優先するなら SDL3 版、今後のリッチ DOM UI 拡張やブラウザ互換配布を重視するなら WebView 版を同一コードベースから選べる状態になった。

---

## 13. Phase C 追記（コンパイラ側不具合 2 件の修正・回帰テスト・実アプリ再検証）

Microdaw 実運用テストで顕在化した `@kw4r3n/triad-compiler` の不具合 2 件を TriadScript リポジトリ側へ修正し、回帰テスト追加と [microdaw-ts](../../microdaw-ts) 上でのライブ検証を完了した。

1. **`triad mutate --all` による `node_modules` 除外 ([test-runner.ts](../packages/compiler/src/test-runner.ts#L310-L435) / [mutate.ts](../packages/compiler/src/mutate.ts#L1340-L1395))**
   - `collectLocalTsGraphs` が TU コンパイル用に辿る外部パッケージ（`@kw4r3n/triad-std/detmath` 等）を `externalFiles: ReadonlySet<string>` として記録し、`mutateFiles` の `--all` ターゲット選択から除外した（コンパイル対象 `cleanUnionFiles` には従来通り含める）。
   - [audit-regressions.test.ts](../packages/compiler/test/audit-regressions.test.ts) に Item 20 回帰テストを追加し、`detmath` 依存の [auto.ts](../../microdaw-ts/auto.ts) に対するローカル CLI 実行でも約 5 秒で終了し `detmath.ts` / `node_modules` が変異対象 0 件（`auto.ts` のみ 145 ミュータント）であることを確認した。
2. **Browser バンドルへの `Symbol.dispose` / `Symbol.asyncDispose` ポリフィル注入 ([build-browser.ts](../packages/compiler/src/build-browser.ts#L753-L772))**
   - `runBrowserBundle` の `esbuild` `banner.js` へ `Symbol.dispose` / `Symbol.asyncDispose` の安全な `Object.defineProperty` ポリフィルを追加し、`app.js` と `triad-worklet.js` の双方で Safari / WebKit2GTK（JSC）起動時の `TypeError: Object not disposable` を解消した。
   - [stage5b-browser-app.test.ts](../packages/compiler/test/stage5b-browser-app.test.ts) に WebKit/Safari 互換 VM 回帰テストを追加し、さらに [microdaw-ts](../../microdaw-ts) の `web-main.ts` をローカルコンパイラでビルドした出力を HTML ポリフィルなしの素の HTTP サーバー経由で `microdaw-webview-host`（WebKit2GTK 4.1）へ読み込ませ、`WEBVIEW_STATE: {"title":"microdaw-ts (WebView)","canvas":"1024x600","appText":"","sab":true,"dispose":"symbol"}` を確認した。

---

## 14. Phase A 追記（最小 CLAP Plugin Host 垂直スライス — C FFI / `*.c.d.ts` / 実 Surge XT レンダリング検証）

Node/C ターゲット向けに TriadScript の C FFI（`*.c.d.ts` + `pkg-config` + `"use unsafe"` / `"use owned"`）を使った最小のオフライン CLAP プラグインホスト垂直スライスを [microdaw-ts](../../microdaw-ts) に実装・検証した。

- **実装構成（C FFI の厳格なターゲット隔離）**:
  - [native/clap-shim](../../microdaw-ts/native/clap-shim/microdaw_clap_shim.h)（`microdaw_clap_shim.c` / `test_synth.c` / `microdaw-clap-shim.pc`）: CLAP 1.x の `dlopen` / `clap_entry` / `clap_plugin_factory` / `CLAP_NOTE_EXPRESSION_TUNING` / `CLAP_EVENT_PARAM_VALUE` / `clap_event_transport_t` を静的ライブラリ `libmicrodaw_clap_shim.a` とテスト楽器プラグイン `microdaw-test.clap` (`microdaw.test-synth`) として実装。
  - [clap.c.d.ts](../../microdaw-ts/clap.c.d.ts)・[clap-ffi.ts](../../microdaw-ts/clap-ffi.ts): `c:microdaw-clap-shim:stdlib.h` と `c:microdaw-clap-shim:microdaw_clap_shim.h` 宣言、`CHandle` + `Resource.ownWith` + `Ptr.box` による RAII 管理、および `keyTuning` / `scanClapHasPlugin` / `findClapPluginFile` / `renderClapPartOffline` を実装。Browser ターゲットの `E4009`（C FFI 禁止）を踏まないよう、[main.ts](../../microdaw-ts/main.ts) と [clap.test.ts](../../microdaw-ts/clap.test.ts) のみに限定してインポートし、`desktop-main.ts` / `webview-main.ts` / `web-main.ts` のグラフには混ぜない境界を維持した。
  - [song.ts](../../microdaw-ts/song.ts)・[render.ts](../../microdaw-ts/render.ts)・[main.ts](../../microdaw-ts/main.ts): `part ... clap` 配下の数値 `auto <u32_id>` カーブを `part.autos` に保持、`applySongMasterAndLimiter` を抽出して内蔵 DSP と CLAP ステム合算後にマスターリミッタを単回適用するよう統合、`--render` に `--clap-dir` フラグを追加。
- **検証結果**:
  - `pnpm run check` / `pnpm run typecheck`: エラー 0（`PKG_CONFIG_PATH="$PWD/native/clap-shim"` 付きで P4 `headercheck` 通過）。
  - `pnpm run test`: `21 passed, 0 failed`（C/JS 両バックエンド）。
  - `pnpm run test:clap`: `4 passed, 0 failed`（C バックエンド。`keyTuning`、`.clap` スキャン・異常パス耐性、`5/4` vs `81/64` の微分音ピッチ差、数値 `auto 1` オートメーション増幅）。
  - `pnpm run prove`: `proved=527 failed=0 unknown=0 timeout=0`
  - `pnpm run mutate`: `killed=177 survived=0 timeout=4 total=181 score=100%`
  - 全リリースビルド成功: `build:node`（472 checks eliminated）・`build:desktop`（467 checks eliminated）・`build:webview`（`dist-web` browser/wasm + `dist-webview` node/c 各 467 checks eliminated + `microdaw-webview-host`）。
  - CLI `--render` 実機確認:
    - 内蔵シンセ＋`microdaw.test-synth` 混在曲を `--jobs=1` / `--jobs=2` でレンダリングし、双方 `frames=101039 duration=2.10s bytes=404200 peak=-19.60dBFS` で一致。
    - システム実プラグイン `/usr/lib/clap/Surge XT.clap`（`org.surge-synth-team.surge-xt`）を `--render` からロードし、`frames=96479 duration=2.01s bytes=385960 peak=-18.67dBFS` のヘッドレス WAV 出力を確認。
- **C FFI + `--release --strict` で観察したコンパイラ知見**:
  1. **`E3004` (`ptr.slice(...)` 一時ボロー)**: `"use owned"` 内で `const s = ptr.slice(n)` とローカル変数へ受けると `E3004` になるため、借用先ヘルパ `appendScaledStereo(outVec, outReadPtr.slice(...), ...)` の引数へ直接渡す記述が必要だった。
  2. **`E4002` (`Vec` フィールドを含むレコード戻り値)**: `"use owned"` から `{ notes: Vec<...>, ... }` のプレーンレコードを返すと非 `Copy` として `E4002` になるため、個別の `"use owned"` ファクトリ関数＋呼び出し側の個別 `using` へ分離した。
  3. **`--release --strict` の C FFI 周り検査 (`T001`/`T002`/`T003`)**: 境界ループの `f * usize(2)` 乗算は `idx < src.length - usize(1)`（事前上限チェック付き）＋ `idx += usize(2)` に整理し、`encodeZeroBytes` の `usize(len)` 変換を `managed` 側へ移すことで `dist-node` の 472 チェック削除まで通過した。

---

## 15. Phase B 追記（WebView リッチ Studio UI・ズーム/ノート長ドラッグ・`/api/inspect` & `/api/export`）

`microdaw-webview`（Browser/Wasm + Node/WebKit2GTK ハイブリッド構成）に、ピアノロールのズーム／パン・ノート長ドラッグ編集とサイドバイサイドの DOM Studio パネルを追加し、Canvas とテキストエディタ・インスペクタ・並列 WAV エクスポートを統合した。

- **実装内容**:
  - [song-edit.ts](../../microdaw-ts/song-edit.ts): コメント・トークン順を保持したまま `len=...` を更新しクリップ終端でクランプする `resizeNoteAtSongTick` を追加。
  - [daw-ui.ts](../../microdaw-ts/daw-ui.ts): ホイール上下ズーム（1.0x〜8.0x、カーソル位置基準アンカー）・左右スクロール／`+` `-` `0` `[` `]` キーボード操作と、Edit モードでの既存ノートクリック＆ドラッグによるノート長リサイズ（プレビュー枠表示・4px 未満の単純クリック時は従来のノート削除を維持）を追加。
  - [webview-api.ts](../../microdaw-ts/webview-api.ts)・[web-main.ts](../../microdaw-ts/web-main.ts)・[webview-main.ts](../../microdaw-ts/webview-main.ts)・[webview-host.c](../../microdaw-ts/webview-host.c):
    - `POST /api/inspect`（ライブ構文・展開診断とパート／FX／Auto／セクション構造 JSON）と `POST /api/export`（`Spawn` 並列または `FakeAudio` 単発 WAV レンダリング＋`?toDisk=1` 原子保存）を追加。
    - `GET /studio.css` / `GET /studio.js` を配信し、`1440×620` リサイズ可能ウィンドウ内の `#app`（1024×600 ピアノロール Canvas）横に `#studio-panel`（`Editor` / `Inspector` タブ・350ms デバウンス診断・`Apply & Save`・`Export WAV`・`version` 管理による Canvas ↔ Editor 双方向同期）をマウント。
    - [test.ts](../../microdaw-ts/test.ts) に `song-edit`（コメント保持リサイズ）・`daw-ui`（ホイールズーム・ノート長ドラッグ）・`webview-api`（`/studio.*`・`/api/inspect`・`editor->canvas` 同期・`/api/export` バイナリ / `?toDisk=1`）の 3 件を追加。
- **検証結果**:
  - `pnpm run typecheck` / `pnpm run check`: エラー 0。
  - `pnpm run test`: `24 passed, 0 failed`（C/JS 両バックエンド）。
  - `pnpm run test:clap`: `4 passed, 0 failed`（C バックエンド）。
  - `pnpm run prove`: `proved=527 failed=0 unknown=0 timeout=0`。
  - `pnpm run mutate`: `killed=177 survived=0 timeout=4 total=181 score=100%`。
  - `pnpm run build:node`（472 checks eliminated）・`pnpm run build:desktop`（467 checks eliminated）・`pnpm run build:webview`（`dist-web` + `dist-webview` 各 467 checks eliminated + `microdaw-webview-host`）すべて成功。
  - WebKit2GTK 4.1 実ウィンドウ起動確認:
    - ディスク曲 (`examples/prism.microdaw`): `WEBVIEW_STATE: {"title":"microdaw-ts — prism.microdaw","canvas":"1024x600","appText":"","sab":true,"dispose":"symbol","studio":true,"editorLen":21090}`
    - プリセットモード: `WEBVIEW_STATE: {"title":"microdaw-ts (WebView)","canvas":"1024x600","appText":"","sab":true,"dispose":"symbol","studio":true,"editorLen":2160}`

---

## 16. Phase 1 追記（CLAP `.clap-state` ＋ `fx clap` インサート ＋ 本家 `surge.microdaw` 実機検証）

Node/C バックエンド側の CLAP ホストを拡張し、本家 Zig 版 `microdaw` と互換な `.clap-state` バイナリ状態復元と `fx clap` エフェクトインサート処理を実装・検証した。

- **実装内容**:
  - [microdaw_clap_shim.h](../../microdaw-ts/native/clap-shim/microdaw_clap_shim.h)・[microdaw_clap_shim.c](../../microdaw-ts/native/clap-shim/microdaw_clap_shim.c)・[test_synth.c](../../microdaw-ts/native/clap-shim/test_synth.c):
    - ホスト拡張に `CLAP_EXT_STATE`（`clap_host_state_t`＋メモリ `clap_istream_t`）と `md_clap_load_state`（一時 `stop_processing` → `st->load` → `start_processing`）、およびステレオ入力付きブロック処理 `md_clap_process_fx` を追加。
    - 自己完結テストバンドル `microdaw-test.clap` へ `"MDTS"` 状態保存・復元を追加し、第 2 プラグインとしてステレオゲイン＋`"MDFX"` 状態復元＋`param_id=1` オートメーション対応のエフェクト `microdaw.test-fx` を追加。
  - [song.ts](../../microdaw-ts/song.ts)・[render.ts](../../microdaw-ts/render.ts)・[webview-api.ts](../../microdaw-ts/webview-api.ts): `ClapFxDef` と配下の数値 `auto <u32_id>` をパース済み AST (`FxDef`) に保持し、`renderPartDryStem` を抽出（`renderPartStemWorker` からも共通利用）。
  - [clap.c.d.ts](../../microdaw-ts/clap.c.d.ts)・[clap-ffi.ts](../../microdaw-ts/clap-ffi.ts)・[main.ts](../../microdaw-ts/main.ts):
    - `applyClapStateNative` / `copyStereoBlock`（事前境界チェック付き `"use owned"` ヘルパ）・`processClapFxOffline`・状態パス解決（`<song>.d/<part>.clap-state` / `<song>.d/<part>@<pluginId>@<n>.clap-state`）を追加（C FFI は引き続き `main.ts` / `clap.test.ts` に厳格隔離）。
    - `main.ts --render` で `fx clap` を持つパートを `renderPartDryStem` → `processClapFxOffline` 連鎖で処理し、`clap` 楽器の `.clap-state`＋`fx clap` も合わせて合算後マスターリミッタを単回適用。
  - [examples/surge.microdaw](../../microdaw-ts/examples/surge.microdaw)＋[examples/surge.microdaw.d](../../microdaw-ts/examples/surge.microdaw.d) を取り込み、[clap.test.ts](../../microdaw-ts/clap.test.ts) に `CLAP_EXT_STATE` と `processClapFxOffline` テスト 2 件を追加（[test.ts](../../microdaw-ts/test.ts) の `comma-drift` FX 総数アサーションを `7` へ更新）。
- **検証結果**:
  - `pnpm run build:clap-shim` / `pnpm run typecheck` / `pnpm run check`: エラー 0
  - `pnpm run test`: `24 passed, 0 failed`（C/JS 両バックエンド）
  - `pnpm run test:clap`: `6 passed, 0 failed`（C バックエンド）
  - `pnpm run prove`: `proved=527 failed=0 unknown=0 timeout=0`
  - `pnpm run mutate`: `killed=177 survived=0 timeout=4 total=181 score=100%`
  - 全リリースビルド成功: `build:node`（**477** checks eliminated）・`build:desktop`（467）・`build:webview`（各 467 + `microdaw-webview-host`）
  - 実プラグイン CLI `--render` 確認（`--clap-dir /usr/lib/clap`）:
    - `examples/surge.microdaw`（`--from 0 --to 8`、Surge XT 3 パートすべて `.clap-state` 復元 + 内蔵ドラム合算）: `frames=230879 duration=4.81s bytes=923560 peak=-26.81dBFS`
    - `examples/comma-drift.microdaw`（`--from 90 --to 104`、`lead` の `org.surge-synth-team.surge-xt-fx` 経由＋`glass` Surge XT＋内蔵シンセ）: `frames=1309268 duration=27.28s bytes=5237116 peak=-14.09dBFS`

---

## 17. Phase 2 追記（WebView Studio UI 双方向編集・サンプル切替・ズーム再生追従）

WebView 版（`microdaw-webview`）の Studio パネルを閲覧専用から双方向編集へ拡張し、ピアノロールのズーム中プレイヘッド追従も実装した。

- **実装内容**:
  - [song-edit.ts](../../microdaw-ts/song-edit.ts): `formatParamNum` / `replaceOrAppendKvToken` 共通ヘルパを用いて、コメント・既存トークン順を保ったまま書き戻す `setPartParam`（`vol`/`pan`）・`setMasterParam`（`gain`/`ceiling`）・`setPartFxParam`（`eq`/`delay`/`reverb`）を追加（`auto` 定義済みパラメータとの競合時は `parseMicrodaw` エラーを返却）。
  - [daw-ui.ts](../../microdaw-ts/daw-ui.ts): `zoomLevel > 1.01` で再生中にプレイヘッドが可視区間から外れた際、`viewStartTick` を自動追従スクロールする処理を追加。
  - [webview-api.ts](../../microdaw-ts/webview-api.ts)・[webview-main.ts](../../microdaw-ts/webview-main.ts):
    - `POST /api/edit`（`partFlag` / `partParam` / `masterParam` / `fxParam`）、`GET /api/examples`（組込 3 曲＋`examples/` 列挙）、`POST /api/examples/load`（`.scl` 動的登録・オープン中ファイル保護のため `detachedExample = true` 扱いでロード）を追加し、`POST /api/inspect` に各 `autoParams` と編集用数値 `params` を追加。
    - `Inspector` タブに `Master`・`Part`（Mute/Solo、`vol`/`pan`）・`FX`（EQ/Delay/Reverb）のインタラクティブコントロールと上部 `Song:` サンプル切替バーを実装（`autoParams` 該当項目は無効化＋`(auto)` 表示）。
  - [test.ts](../../microdaw-ts/test.ts) に 3 テスト追加（`song-edit` のパラメータ書き換え＋`auto` 競合拒否、`daw-ui` のズーム再生追従、`webview-api` の `/api/edit`・`/api/examples`・`/api/examples/load` 非破壊確認）。
- **最終検証結果**:
  - `pnpm run build:clap-shim` / `pnpm run typecheck` / `pnpm run check`: エラー 0
  - `pnpm run test`: `27 passed, 0 failed`（C/JS 両バックエンド）
  - `pnpm run test:clap`: `6 passed, 0 failed`（C バックエンド）
  - `pnpm run prove`: `proved=527 failed=0 unknown=0 timeout=0`
  - `pnpm run mutate`: `killed=177 survived=0 timeout=4 total=181 score=100%`
  - 全リリースビルド成功: `build:node`（477 checks eliminated）・`build:desktop`（467）・`build:webview`（各 467 + `microdaw-webview-host`）
  - WebKit2GTK 4.1 起動スモーク（`examples/prism.microdaw`）: `WEBVIEW_STATE: {"title":"microdaw-ts — prism.microdaw","canvas":"1024x600","appText":"","sab":true,"dispose":"symbol","studio":true,"editorLen":21090}`








