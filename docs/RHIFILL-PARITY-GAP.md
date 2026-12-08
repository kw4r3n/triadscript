# Rhifill `zig-final` と `main` の機能差分および再実装優先度

> **ステータス（スナップショット記録）:** 本書は `zig-final`（`bb6768c`）と初期 TriadScript 版 `main`（`b2c91fa`）の差分分析である。ここで挙げた P0（§3.1〜3.9）および P1（§4.1〜4.8）の項目は、その後 `/home/kw4/Work/Projects/Tools/rhifill` の `main`（`f952019`..`dcfff45`）ですべて実装された。

この文書は、元の Zig と C で書かれた Rhifill（`/home/kw4/Work/Projects/Tools/rhifill` のタグ `zig-final`、コミット `bb6768c`）から、現行の TriadScript 版（ブランチ `main`、コミット `b2c91fa`）へ移行した際に欠落または縮小した機能を網羅し、再実装の要否を分類します。対象リポジトリのコード自体は変更せず、静的比較で確認した実装事実のみを記載します。

比較対象の基準コミットは次のコマンドで確認できます。

```sh
git -C /home/kw4/Work/Projects/Tools/rhifill rev-parse --short "zig-final^{commit}"
git -C /home/kw4/Work/Projects/Tools/rhifill rev-parse --short HEAD
```

## 1. 比較の前提と判断基準

比較元は `/home/kw4/Work/Projects/Tools/rhifill` の `zig-final`（`bb6768c`）、比較先は同リポジトリの `main`（`b2c91fa`）および [packages/sdl](../packages/sdl) のネイティブ SDL3 バインディングです。現行版では `libghostty-vt`（同一ピン留めコミット）、SDL3、33 個の設定キー、17 アクションのキーバインド、二分木ペイン分割、タブバー、終了確認モーダル、セッション保存と復元、`notify-send` 連携の骨格が移植済みです。

優先度の分類は次の 3 つの基準で行います。

- **製品仕様との整合（`zig-final:PRODUCT.md`）.** Linux、Wayland、KDE Plasma 上の日常開発で、日本語と欧文が混在する出力を崩さず読み、シェルと TUI を違和感なく操作でき、待機中の AI エージェントを確実に見分けられることを最優先とします。
- **Experience First.** 機能数を増やすより、文字送り、IME 位置、マウス座標、通知、データ保護といった日常ループの完成度を優先します。
- **Laziness Protocol.** 現行 `main` の簡潔な仕組みで代替済みのものや、維持コストに対して利用頻度が低いものは見送り、必要な変更だけを最小の層へ入れます。

各ギャップは次の 4 段階へ分類します。

- **P0 再実装必須.** セキュリティ事故、データ損失、設定済みまたは案内済み機能の破損、製品中核の破綻に直結する項目です。
- **P1 再実装する価値が高い.** 日常の視認性、TUI 互換、操作感、描画性能を大きく引き上げる項目です。
- **P2 用途次第で検討.** 有用性はあるものの実装コストや外部依存が大きく、実利用で必要になった時点で着手すればよい項目です。
- **見送って良いもの.** 現行の設計で置き換え済みの機能、旧構成の後始末、費用対効果が合わない項目です。

## 2. 優先度別サマリ一覧表

| 優先度 | 領域 | 項目 | 判断理由 | 変更対象 |
| :--- | :--- | :--- | :--- | :--- |
| P0 | セッション | 秘密情報の保存抑止、上書き保護、終了時保存 | 平文漏洩と設定・履歴消失を防ぐ | `rhifill` |
| P0 | ウィンドウ | `SDL_HINT_QUIT_ON_LAST_WINDOW_CLOSE=0` | WM の閉じるボタンで確認モーダルが素通りする | `triad-sdl` + `rhifill` |
| P0 | 描画 | 対話ウィンドウ透過の有効化と行背景クリア修正 | `opacity` 設定が対話起動で無効化されている | `rhifill` |
| P0 | 入力 | 非 bracketed-paste 時の危険ペースト拒否 | 改行を含むコマンド誤実行を防ぐ | `rhifill` |
| P0 | ペイン | 入れ子仕切りドラッグ親矩形と 16 DIP 当たり判定 | 入れ子分割のドラッグ比率が壊れている | `rhifill` |
| P0 | ライフサイクル | タブ削除補正、背景タブ更新、PTY 終了掃除 | 別タブずれや誤タブ閉じ、残存オーバーレイを防ぐ | `rhifill` |
| P0 | エージェント | 持続作業判定、BELL/OSC 通知、非フォーカス通知、実名表示、`notify-send` 安全化 | 待機検知の誤報と無通知、インジェクションを防ぐ | `rhifill` |
| P0 | IME | プリエディット折り返し・キャレット・キャンセル | 日本語変換中の表示崩れと誤送信を防ぐ | `triad-sdl` + `rhifill` |
| P0 | マウス | CJK 可変幅座標逆変換、ボタン解放追跡、ホイール積算 | `2:3` や `3:5` 環境で TUI クリックとドラッグがずれる | `rhifill` |
| P1 | レイアウト | 連続表ブロックの縦列揃え（`layoutFrame`） | 製品仕様の核心であり `triad prove` と相性が良い | `rhifill` |
| P1 | 描画 | Bold、Italic、下線種別、下線色、Overline、空セル装飾 | コードと TUI の判読性に直結する | `rhifill` |
| P1 | 描画 | 罫線とブロック要素（`U+2500..U+259F`）の幾何描画 | 隙間ない表と TUI 枠線を実現する | `rhifill` |
| P1 | プロトコル | DEC 1004 フォーカス報告 | vim や tmux 等の TUI 自動処理が動く | `rhifill` |
| P1 | 選択 | 3px ドラッグしきい値、画面外捕捉、スクロール追従、末尾空行 | 誤クリック選択とコピー欠落を防ぐ | `triad-sdl` + `rhifill` |
| P1 | 性能 | ダーティ行スキップ、分割 `pane_buffer`、2ms 集約、デバイスリセット | 分割時の再描画負荷と電力消費を下げる | `triad-sdl` + `rhifill` |
| P1 | PTY | 書き込み背圧処理と 3900B ペースト上限撤廃 | 大量ペーストや高負荷出力の欠落を防ぐ | `rhifill` |
| P1 | 操作・設定 | OSC 10/11/12、最小サイズ強制、設定警告、`-e` 直接実行、小コスト品質改善 | 日常の細かい違和感と切り分け難度を減らす | `triad-sdl` + `rhifill` |
| P2 | 描画 | Kitty Graphics プロトコルと画像表示 | `libpng` と大規模実装が必要で用途依存 | `rhifill` |
| P2 | 描画 | 複数セル HarfBuzz ランシェーピングと重複グリフ統合 | リガチャが必要になった時点で検討 | `rhifill` |
| P2 | UI | UI クロームの複数行 UTF-8 折り返し | 確認ダイアログ以外は 1 行省略で実用上足りる | `rhifill` |
| P2 | 設定 | 任意 `cell_ratio`（`a:b`）と浮動小数 `font_size` | 既定の 4 モードと整数 2pt 刻みで当面足りる | `rhifill` |
| P2 | セッション | Nushell `r#'...'#` と `fish` 向けクォート | `nu` 常用なら `r#'...'#` のみ先行検討 | `rhifill` |
| P2 | キー入力 | Left-Alt と AltGr 区別、90 キー名テーブル、Unicode 折りたたみ | 欧州配列や特殊キー使用時に検討 | `triad-sdl` + `rhifill` |
| P2 | テスト | 実コンポジタ結合テスト（`kwin_wayland`）と `--test-ui` | 描画回帰を CI で縛りたくなった時に検討 | `rhifill` |
| 見送り | セッション | 旧 `session.json` スキーマ互換読み込み | 移行時の 1 回で更新される | なし |
| 見送り | 開発基盤 | `RHIFILL_INPUT_TRACE=1` と `mise.toml` への 6 タスク再二重化 | `package.json` へ一本化済み | なし |
| 見送り | テスト | 旧 JSON ゴールデンランナー（74 件）の移植 | `triad test`、`prove`、`mutate` へ統合済み | なし |
| 見送り | 配布 | `install.sh` の旧 Avalonia ランチャー掃除 | 移行期の役目を終えている | なし |
| 見送り | 端末 | 50 MB 固定バイト上限スクロールバック | 設定可能な `scrollback_lines` の方が扱いやすい | なし |
| 見送り | 既定値 | 旧フォント名・25pt・1800x1080・タブ 32・CWD 4096B の全面戻し | `rhifill.conf` で上書きできる | なし |
| 見送り | UI 細部 | 動的タブ数確認文面、タイトル通知複製、3 物理 px 枠、`kreadconfig6` 起動 | 現行のペインヘッダ通知と DIP 枠が簡潔 | なし |
| 見送り | CLI | 4 分割スモークフラグ群 | 現行の `--smoke` 1 本で十分 | なし |

## 3. P0 再実装必須（安全性・データ保護・製品中核の破綻）

### 3.1 セッション保存の安全性とデータ保護

- **秘密情報スクラブ（`argvLooksSecret`）.** `zig-final:spikes/native-pane/src/session.zig:100-135,312-319` と `zig-final:spikes/native-pane/src/main.zig:1136` は、`-p<secret>`、`authorization`、`password`、`token` を大文字小文字区別なく検査し、該当コマンドを `session.json` へ保存しませんでした。現行の `rhifill/src/session.ts` と `rhifill/src/app.ts:1704-1715` にはフィルタがなく、平文の秘密情報が保存されて次回起動時にシェルへ自動入力されます。
- **`-e`、`--no-restore`、部分復元失敗時の `session.json` 保護.** `zig-final:spikes/native-pane/src/main.zig:1460-1501` は `-e` 起動時と `restore_session = false` 時にロックと保存を行わず、部分復元失敗時には `session_file` を閉じて上書きを防いでいました。現行の `rhifill/src/app.ts:2637-2638,2795-2810,3589,3600,4025-4029` は常に `session.lock` を取得して周期保存を回すため、`-e` 単発コマンドや復元失敗後のフォールバックウィンドウで既存の `session.json` が破壊されます。
- **`SDL_EVENT_QUIT` 時の終了前保存と無変更ディスク書込の抑止.** `zig-final:spikes/native-pane/src/main.zig:1145,1474-1476,1691-1696` は `defer` で `SIGINT` や `SIGTERM` による `SDL_EVENT_QUIT` を含む全正常終了で保存し、`session_last` との比較で変化がない場合はディスクへ書きませんでした。現行の `rhifill/src/app.ts:3049-3051,4025-4029` は `ev.kind === "quit"` で保存せずに終了し、起動中は 2 秒ごとに無変更でもディスクへ書き続けます。
- **入れ子シェル除外と切り詰めコマンドライン拒否.** `zig-final:spikes/native-pane/src/main.zig:1095-1102,1136` は 14 種のシェル名（`nu`、`bash`、`zsh`、`fish`、`sh` ほか）を除外し、`zig-final:spikes/native-pane/src/bridge.c:490-528` は 8192 バイト上限に達した `/proc/<pid>/cmdline` を不完全として破棄していました。現行の `rhifill/src/app.ts:1431-1436,1460,1704-1715` は親シェル `child_pid` だけを除くためサブシェルが再入力され、4096 バイト超のコマンドを途中で切って保存します。

### 3.2 WM 閉じるボタンの確認モーダル有効化

- **`SDL_HINT_QUIT_ON_LAST_WINDOW_CLOSE = "0"` の設定.** `zig-final:spikes/native-pane/src/main.zig:1515` はこのヒントを設定し、ウィンドウマネージャの閉じるボタン押下で `SDL_EVENT_WINDOW_CLOSE_REQUESTED` だけを受け取って終了確認モーダルを出していました。現行の `packages/sdl/src/sdl_native_shim.c` はヒントを設定しないため SDL3 が `SDL_EVENT_QUIT` を同時発行し、`rhifill/src/app.ts:3049-3051` が `shouldQuit = true` で即終了して確認モーダル（`CONFIRM_CLOSE_WINDOW`）を素通りします。

### 3.3 対話ウィンドウの透過修正

- **`SDL_WINDOW_TRANSPARENT` の要求と不透過フォールバック.** `zig-final:spikes/native-pane/src/main.zig:1520-1527` は `opacity < 255` のとき `SDL_WINDOW_TRANSPARENT` でウィンドウを開き、コンポジタ拒否時は不透過へフォールバックしていました。現行の `rhifill/src/app.ts:2645-2646` は `packages/sdl/src/native.ts:262-273` の `defaultWindowOptions`（`transparent: false` 固定）を使うため透過が機能しません。さらに `rhifill/src/c/rhifill_render.c:795-797` は行の背景クリアで非プリマルチプライ RGB のまま `SDL_BLENDMODE_NONE` を使っており、ウィンドウクリアとアルファ計算が食い違っています。

### 3.4 非 bracketed-paste 時の危険な複数行ペースト拒否

- **`ghostty_paste_is_safe` の呼び出し.** `zig-final:spikes/native-pane/src/bridge.c:1204-1205` と `zig-final:spikes/native-pane/src/main.zig:2218` は DEC モード 2004 が無効な状態で危険なペーストが来ると拒否し、`"Rhifill: multiline paste refused without bracketed-paste mode"` を表示していました。現行の `rhifill/src/c/rhifill_vt.c:489-511`（`ts_rhi_vt_encode_paste`）は `ghostty_paste_is_safe` を呼ばず、確認なしで複数行をシェルへ流し込みます。

### 3.5 入れ子ペイン仕切りドラッグの親矩形と当たり判定

- **各仕切りの親部分木矩形とグラブオフセット、16 DIP 当たり判定.** `zig-final:spikes/native-pane/src/panes.zig:126-176` と `zig-final:spikes/native-pane/src/main.zig:1936-1958,1986-1995` は、仕切りごとに親ノードの部分木矩形と押下オフセットを返し、最小ペイン幅で動的にクランプし、4 DIP 境界を前後 6 DIP 広げて 16 DIP の当たり判定を確保し、キー入力・リサイズ・フォーカス喪失・ペイン終了でドラッグを解除していました。現行の `rhifill/src/app.ts:3737-3745,3799-3817` は `dragDivParentRect` に常にウィンドウ全体を入れており、3 分割以上の入れ子で比率計算が破綻します。また `rhifill/src/panes.ts:704-730` はスケーリングなしの `±2` 物理 px 判定と固定 `[150..850]` クランプになっており、キーボード操作や終了時のドラッグ解除も抜けています。

### 3.6 タブ・オーバーレイ・PTY 終了ライフサイクルの不整合

- **左タブ削除時の `activeTab` 補正.** `zig-final:spikes/native-pane/src/main.zig:1064` は `i < self.active` のタブが閉じたときに `self.active -= 1` を実行していました。現行の `rhifill/src/app.ts:3566,3607,3984` は `activeTab >= tabCount` の上端クランプしかしないため、アクティブタブより左のタブを閉じると別のタブへフォーカスがずれます。
- **背景 PTY 終了時のメニュー・確認モーダル・ホバー掃除.** `zig-final:spikes/native-pane/src/main.zig:1679-1688` はいずれかの PTY が終了した時点でメニューと確認モーダルを閉じ、ホバーとカーソルをリセットしていました。現行の `rhifill/src/app.ts:3981-3992` はこれらを閉じないため、背景タブ終了で配列が詰まった後に古い `confirmTargetTab` を確定して別のタブを閉じる危険があります。
- **リサイズとフォント拡縮時の全タブ PTY 更新.** `zig-final:spikes/native-pane/src/main.zig:1047-1052` はウィンドウリサイズやフォント変更時に全タブのセル数を更新していました。現行の `rhifill/src/app.ts:3095,3374` は `activeTab` のみ更新するため、裏タブの PTY と描画行数が古いまま残ります。
- **コンテキストメニュー分割失敗時のツリー巻き戻し.** `rhifill/src/app.ts:3644-3663` は `splitPaneTree` 後に `poolSpawnSlot` が失敗してもツリーを戻さず、PTY のない孤立ペインを残します。
- **単一ペイン閉じ時のプロセスグループ `SIGHUP`.** `zig-final:spikes/native-pane/src/bridge.c:971-1000` は終了時にシェルグループ `-pid` と前面グループ `-fg_pgid` の双方へ `SIGHUP` を送っていました。現行の `rhifill/src/c/rhifill_pty.c:284`（`ts_rhi_pty_close`）は `child_pid` 単体へしか送らず、バックグラウンド子プロセスが取り残されます。
- **`focusLost` 時の確認モーダル閉じとリサイズ時のメニュー再配置.** `zig-final:spikes/native-pane/src/main.zig:1873-1885` と `zig-final:spikes/native-pane/src/menu.zig:105-116` はフォーカス喪失で確認モーダルも閉じ、リサイズ時にメニュー位置を再計算していました。現行の `rhifill/src/app.ts:3082-3155` は `confirmKind` を開いたままにし、`menuGeom` も更新しません。

### 3.7 エージェント検知とデスクトップ通知の信頼性

- **ウィンドウ非フォーカス時とメニュー表示中の通知発火.** `zig-final:spikes/native-pane/src/main.zig:1643` は `tab == work && id == work.focused && work.window_focused && !menu.visible` の場合だけ通知を抑止していました。現行の `rhifill/src/app.ts:2296-2311` はウィンドウのフォーカス状態を持たないため、Rhifill を裏へ回してもアクティブペインの通知が出ません。
- **3 秒持続作業しきい値による誤検知防止.** `zig-final:app/layout/layout.zig:1898-2485`（`busyStart` 1500ms、`agentNext` アイドル 1500ms、持続作業 3000ms）は単発の再描画やカーソル点滅を無視していました。現行の `rhifill/src/agent.ts:27,80-126` は 3000ms の持続判定を落としたため、わずかな出力で `AGENT_RUNNING` に移り 2500ms 後に毎回 `ALERT_WAITING` を発火します。
- **BELL（`\x07`）と OSC 9・777 通知フック.** `zig-final:spikes/native-pane/src/bridge.c:562-585,833-834` は `GHOSTTY_TERMINAL_OPT_BELL` と `GHOSTTY_TERMINAL_OPT_DESKTOP_NOTIFICATION` を繋いでいました。現行の `rhifill/src/c/rhifill_vt.c:101-105` はこれらを登録していません。
- **エージェントプロセス名とペインタイトルの明示.** `zig-final:spikes/native-pane/src/main.zig:731-735,845-872,1405-1411` はどのエージェントが待機中かをヘッダ、タブラベル、ツールチップ、通知本文へ出していました。現行の `rhifill/src/chrome.ts:620-622` と `rhifill/src/app.ts:1976-2028,2281-2312` はプロセス名を捨てて `"agent waiting"` と固定通知文しか出しません。
- **`notify-send` の安全化と子プロセス回収.** `zig-final:spikes/native-pane/src/bridge.c:337-432` は Pango マークアップ（`&<>`）のエスケープ、`--` 区切り、2 秒レート制限と合流、同時 32 上限、`waitpid(WNOHANG)` 回収と 5 秒 `SIGKILL` を備えていました。現行の `rhifill/src/app.ts:674-685` はこれらを持たず、ハイフン始まりのタイトルや `<` を含む通知で誤動作します。

### 3.8 日本語 IME プリエディットの整合性

- **折り返し、編集キャレット描画、端末カーソル非表示、文字種別フォント解決.** `zig-final:spikes/native-pane/src/main.zig:594-689,1315,1327-1363` は `ghostty_unicode_grapheme_width` で文字送りグリッドに沿って複数行折り返し、編集キャレット（`event.edit.start`）を描き、変換中は端末カーソルを隠し、折り返し後の位置へ `SDL_SetTextInputArea` を置いていました。現行の `rhifill/src/c/rhifill_render.c:969-1032` と `rhifill/src/app.ts:1154-1210` と `rhifill/src/layout.ts:244` は 1 行クリップ、キャレット無描画、先頭文字依存の単一フォント選択、端末カーソル位置固定になっています。
- **変換キャンセル（`SDL_ClearComposition`）.** `zig-final:spikes/native-pane/src/main.zig:490-533` はペイン切替・タブ切替・終了時に `SDL_ClearComposition` と保留イベント破棄を実行していました。現行の `rhifill/src/app.ts` と `packages/sdl` には該当 API がなく、別ペインへ変換途中状態が漏れます。

### 3.9 可変幅 CJK 行のマウス報告整合

- **`virtualMouseX` 逆変換、ボタン別解放追跡、小数ホイール積算.** `zig-final:spikes/native-pane/src/main.zig:558-593,1199-1207,2245-2338` と `zig-final:spikes/native-pane/src/bridge.c:2744-2746` は `2:3` や `3:5` の行座標を均等セルへ逆変換して `TRACK_LAST_CELL` を有効化し、ボタン 1..3 のビットマスクで Shift 途中押下やフォーカス喪失・ペイン切替・メニュー表示時のボタン解放を補完し、`WheelRoute` で小数デルタを積算していました。現行の `rhifill/src/app.ts:3763-3941` と `rhifill/src/c/rhifill_vt.c:513-568` は生の `relX` を渡すため和文の右側でクリック列がずれ、ドラッグ中のボタン番号や解放漏れも発生します。

## 4. P1 再実装する価値が高い（差別化・視認性・操作感・性能）

### 4.1 連続表ブロックの縦列揃え（`layoutFrame`）

`zig-final:spikes/native-pane/src/bridge.c:1326-1334` と `zig-final:app/layout/layout.zig:1572-1831` は、罫線交差文字 16 種（`│┃║┼├┤┬┴╭╮╰╯┌┐└┘`、ASCII の `|` は除外）を種別 3 として連続行ブロックの列を揃えていました。現行の `rhifill/src/layout.ts:99-147` と `rhifill/src/c/rhifill_vt.c:313-339` は行単位の計算しか持ちません。和文混在の表を `2:3` や `3:5` で崩さず表示する機能は Rhifill の存在意義そのものであり、純粋関数として `triad prove --strict` と `triad mutate` で保護できます。

### 4.2 Bold、Italic、下線種別、下線色、Overline、空白セル装飾

`zig-final:spikes/native-pane/src/bridge.c:1360-1377,1944-1965` と `zig-final:spikes/native-pane/src/main.zig:36-55,371-378` は、`FT_GlyphSlot_Embolden`、`FT_GlyphSlot_Oblique`、5 種の下線（単線、二重線、波線、点線、破線）、SGR 58 下線色、SGR 53 上線、空白セルへの装飾を描画していました。現行の `rhifill/src/c/rhifill_render.c:702-718,867-930` はこれらをすべて単一スタイル直線か無視へ落としています。コンパイラエラーの波線下線やシンタックスハイライトの太字・斜体に直結するため価値が高いです。

### 4.3 罫線とブロック要素（`U+2500..U+259F`）の幾何描画

`zig-final:spikes/native-pane/src/main.zig:57-143` は罫線、分割ブロック、シェード、クアドラントを SDL 矩形で直接描画していました。現行の `rhifill/src/c/rhifill_render.c` はフォント依存のため可変幅配置時に縦横の隙間が出やすく、幾何描画の再実装で TUI の見た目が大きく改善します。

### 4.4 DEC 1004 フォーカス報告（`\x1b[I` / `\x1b[O`）

`zig-final:spikes/native-pane/src/bridge.c:2778-2795` はペイン・タブ・ウィンドウのフォーカス切替時に `ghostty_focus_encode` を送信していました。現行の `rhifill/src/c/rhifill_vt.c` と `rhifill/src/app.ts:3142-3155` には実装がなく、Neovim の外部ファイル再読込や tmux の自動処理が発火しません。C シム数行で対応できます。

### 4.5 選択操作の仕上げ

`zig-final:spikes/native-pane/src/main.zig:449-451,1615-1626,2227,2250-2297,2315` と `zig-final:spikes/native-pane/src/bridge.c:1138-1193` にあった次の 5 項目は日常の誤操作とコピー漏れを防ぎます。

- 左クリック時の 3px ドラッグしきい値（単なるクリックで 1 セル選択状態にしない）。
- `SDL_CaptureMouse` によるウィンドウ外ドラッグ追従。
- コピー時の末尾空行（非折り返し改行）保持。
- ドラッグ中の画面端自動スクロール、ホイール、`Shift+PageUp`、`Shift+PageDown` による選択終端の追従。
- 通常キー入力時の選択解除。

### 4.6 描画負荷の削減とレンダーリセット復旧

`zig-final:spikes/native-pane/src/main.zig:1294-1302,1585-1591,1731-1773,2346-2351` はダーティ行スキップ、分割時の `pane_buffer`（`SDL_TEXTUREACCESS_TARGET`）、2ms 出力集約と 16ms 描画間隔、`SDL_EVENT_RENDER_DEVICE_RESET` 時のグリフキャッシュ破棄を備えていました。現行の `rhifill/src/c/rhifill_vt.c:279` には `ts_rhi_vt_row_is_dirty` が既に存在するにもかかわらず `rhifill/src/app.ts:1146-1176` から呼ばれておらず、毎フレーム全ペインの全行を描き直しています。

### 4.7 PTY 書き込み背圧処理と 3900B ペースト上限撤廃

`zig-final:spikes/native-pane/src/bridge.c:61,272,587-611,689-784` は非同期の読込 4 MiB・書込 1 MiB キューを持ち、長文ペーストでも欠損しませんでした。現行の `rhifill/src/c/rhifill_pty.c:208-225` は同期 `write()` が `EAGAIN` で残りを捨てるため、その回避策として `rhifill/src/app.ts:3386,3630` がペーストを 3900 バイトで打ち切っています。再送キューを入れて上限を戻す価値があります。

### 4.8 小コストで効果が高い品質改善群

個別の労力が小さく日常利用の引っかかりを消せる項目をまとめます。

- **動的ペイン色（OSC 10・11・12）の反映.** `zig-final:spikes/native-pane/src/main.zig:1274-1285,1308-1314` と違い、現行 `rhifill/src/app.ts:1167-1174` は静的設定色のみ使います。
- **ウィンドウタイトルの即時追従と裏タブタイトル更新.** `zig-final:spikes/native-pane/src/main.zig:845-872,1707` と違い、現行 `rhifill/src/app.ts:2420-2441` はタブ・ペイン切替後に古いタイトルが残り、裏タブのタイトルも更新されません。
- **ウィンドウ最小サイズ強制と分割前最小サイズ検査.** `zig-final:spikes/native-pane/src/panes.zig:198-210`、`main.zig:1224-1227,1705-1706` のように極小ウィンドウや極小ペイン生成を防ぎます。
- **設定の stderr 警告、BOM 除去、単独 `\r`、1 MiB 上限、`font_fallback` 正規化.** `zig-final:spikes/native-pane/src/config.c:66-81,124-219` にある設定ミス検知を `rhifill/src/config.ts:310-489` へ戻します。
- **`-e` 生 `argv` 直接渡し、未知フラグエラー、`getpwuid` 解決、`RHIFILL_SHELL` の `isNuEnv` 反映.** `rhifill/src/main.ts:77-86` の再連結と再分割、未知フラグ無視、ログインシェル見落としを直します（`zig-final:bridge.c:33-47,915-943`、`main.zig:1428-1436`）。
- **キーボードとコンテキストメニューの共通ディスパッチ化と細部修正.** セパレータと右クリックの誤反応防止、ホバー状態のリセット統一、非フォーカスカーソル描画、最終列背景の右端延長、論理 DIP `(8, 6)` 余白、カラー絵文字プリマルチプライ合成、Faint の背景 50% ブレンド、`kdeglobals` の `[KDE]` セクション判定、`pickPane` の木走査順タイブレークを含みます。

## 5. P2 用途次第で検討（必要性を体感してから）

- **Kitty Graphics プロトコルと画像描画.** `zig-final:spikes/native-pane/src/bridge.c:64-262,1378-1547` と `main.zig:220-325` の再実装には `libpng` 依存、8K 縮小、3 レイヤ合成、フレーム毎テクスチャ GC が必要です。端末内で画像を常時見る運用をするなら P1 へ引き上げますが、テキスト中心なら軽量さを保つために後回しにできます。
- **複数セル HarfBuzz ランシェーピング（リガチャ）と重複グリフ統合.** `zig-final:spikes/native-pane/src/bridge.c:1812-1839,2068-2282` のラン単位キャッシュ、オーバーラップ統合、欠損グリフ豆腐枠はコード量が増えるため、合字表示が必要になってから検討します。
- **UI クロームの複数行 UTF-8 折り返し.** `zig-final:spikes/native-pane/src/chrome.zig:274-337` はヘッダやツールチップを折り返して高さを伸縮させていました。確認モーダル本文の 2 行描画（高さは現行 `rhifill/src/chrome.ts:859` が予約済み）だけを P1 として直し、他は 1 行省略で様子を見ます。
- **任意 `cell_ratio`（`a:b`）と浮動小数 `font_size`.** 現行の `auto`、`1:2`、`2:3`、`3:5` と整数 `2pt` ズーム（`rhifill/src/config.ts:117-124`、`app.ts:3366-3379`）で不足が出たときに拡張します。
- **Nushell `r#'...'#` クォートと `fish` 向けクォート.** `zig-final:spikes/native-pane/src/session.zig:54-81,137-185` のクォート方式は、Nushell 復元の単一引用符エスケープ不具合を踏む頻度や `fish` 利用の有無に応じて部分導入します。
- **Left-Alt と AltGr 区別、90 キー名テーブル、Unicode 折りたたみ.** `zig-final:spikes/native-pane/src/bridge.c:2643-2710` と `bindings.zig:35-54,185-294` は欧州キーボード配列や特殊キーを割り当てたい需要が出てから追加します。
- **Wayland 実コンポジタ結合テスト（`kwin_wayland` 1x・1.5x・2x）と `--test-ui`.** `zig-final:tests/native-host-parity/run.py`、`wayland.sh`、`parity_test.zig` は維持コストが高いため、P0 と P1 のイベントループ修正を一通り入れた後に回帰防止として再整備するか判断します。

## 6. 見送って良いもの（再実装不要・現行維持）

- **旧 `session.json` スキーマ互換.** `zig-final` の `tabs[].tree.nodes[]` 形式を現行の `tabs[].nodes[]` 側で読む必要はありません。1 回の再起動で新形式へ置き換わります。
- **`RHIFILL_INPUT_TRACE=1` と `mise.toml` への 6 タスク再二重化.** ビルド・検証・起動コマンドは現行 [package.json](../../rhifill/package.json) へ一本化されており、`mise.toml` との二重管理に戻す価値はありません。
- **旧 `app/layout/cases/*.json` 74 件の JSON ランナー移植.** `triad test`、`triad prove --strict`、`triad mutate` に置き換わっています。未カバーの境界ケースだけを現行の `test/core.test.ts` と `test/mutate.test.ts` へ追加する方が簡潔です。
- **`install.sh` の旧 Avalonia ランチャー掃除.** 過去の `rhifill-native` と `rhifill-avalonia` の削除処理は移行期の役目を終えています。
- **50 MB 固定バイト上限スクロールバック.** 現行の `scrollback_lines` 設定（既定 10000 行）の方が利用者にとって見積もりやすく上位互換です。
- **旧既定値への全面差し戻し.** `Morimo Code Latin1216 JP95`、25pt、初期サイズ `1800x1080`、無色既定値への戻しは不要で、必要なら `rhifill.conf` で設定できます。復元タブ上限 16 と CWD 上限 512 バイトは、日常で窮屈になった場合のみ定数を引き上げれば済みます。
- **確認ダイアログの動的タブ数文面、タイトルバーへの一時通知複製、フォーカス枠 3 物理 px 固定、`kreadconfig6` サブプロセス起動.** 現行のペインヘッダ通知と DIP 単位の枠線の方が簡潔で、高 DPI でも一貫します。`kdeglobals` は現行の直接読込に `[KDE]` セクション判定を足すだけでサブプロセス起動を避けられます。
- **`--smoke-panes`、`--smoke-controls`、`--smoke-prefix`、`--smoke-ime-edge` の 4 分割フラグ.** 現行の `--smoke` 1 本で基本のスモーク確認は足ります。

## 7. `@kw4r3n/triad-sdl/native` で必要な最小追加 API（TriadScript 側実装済み: `647464e`）

`rhifill` 側の修正に加え、[packages/sdl/src/native.ts](../packages/sdl/src/native.ts) と [packages/sdl/src/sdl_native_shim.c](../packages/sdl/src/sdl_native_shim.c) 側で要求していた以下の最小 API はすべてコミット `647464e` で実装済みです。

- **P0 向け（実装済み）.** `SDL_HINT_QUIT_ON_LAST_WINDOW_CLOSE="0"`（`sdl_native_shim.c` 既定設定）、および `clearComposition`（`SDL_ClearComposition`）。ウィンドウ単位の `transparent` オプション自体は既存 `SdlWindowOptions` に定義済みのため、`rhifill` 側から有効化できます。
- **P1 向け（実装済み）.** `setWindowMinimumSize`（`SDL_SetWindowMinimumSize`）、`captureMouse`（`SDL_CaptureMouse`）、および `renderDeviceReset` / `renderTargetsReset` イベント転送。
- **P2 向け（実装済み）.** 修飾キービットでの左 Alt（`SDL_MOD_LALT` / `hasModLAlt`）、右 Alt（`SDL_MOD_RALT` / `hasModRAlt`）、および `SDL_MOD_MODE` / `hasModMode` の区別。

## 8. 現行 `main` での拡張項目と元から未実装の項目

以下は `zig-final` からの退行ではないため、ギャップ一覧から切り離して記録します。

- **現行 `main` での拡張項目.** エージェント検知対象の 3 種から 11 種への拡大（`rhifill/src/agent.ts:53-77`）、`scrollback_lines` 設定追加、`ContextMenu` と `Shift+F10` によるメニュー起動、新規タブ作成時の作業ディレクトリ引き継ぎ、タブとペイン上での `pointer` と `text` カーソル形状設定。
- **`zig-final` でも未実装だった項目.** 設定ホットリロード、ダブルクリックとトリプルクリック選択、矩形選択、URL クリック、中クリックペースト、OSC 7・OSC 8・OSC 52、カーソル点滅、スクロールバー UI、キーボードでのペインサイズ変更・ズーム・入替、番号指定のタブ切替、`SDL_SetAppMetadata` と独自 Wayland `app_id` とウィンドウアイコン設定。
