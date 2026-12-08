# TriadScript クロスプラットフォーム対応設計（Phase 1 / Phase 2）

作成日: 2026-12-01  
親ドキュメント: [DESIGN-v0.md](DESIGN-v0.md) / [STAGE2-DESIGN.md](STAGE2-DESIGN.md) / [STAGE5-DESIGN.md](STAGE5-DESIGN.md)

---

## 1. 全体方針（2 段階）

TriadScript の OS 対応は、既存の Linux 向け健全性・非サンドボックス境界・C11/Wasm 実行モデルを維持したまま、検証可能な範囲から段階的に広げる。

- **Phase 1（実装済み）**:
  - **macOS (`darwin`, arm64 / x64) フル対応**: Node-API C バックエンド、`wasm32` ビルド（Homebrew LLVM 自動探索）、`headercheck`（LP64 の `long`/`unsigned long` 互換）、`@kw4r3n/triad-sdl`（`-dynamiclib -undefined dynamic_lookup` と `-framework`/`-F`/`.dylib` リンカフラグ許可）、`triad_core.h`/`triad_napi.h` の `__APPLE__` 分岐。
  - **Windows (`win32`, x64) 基盤対応**: `managed` 層・`wasm` バックエンド・`scripts/build-packages.mjs`・キャッシュディレクトリ（`%LOCALAPPDATA%` + POSIX `0o700`/`getuid` 検査の OS ガード）・`splitShellFlags`（Windows `\` パス保持）・POSIX 絶対パス判定の `isAbsolute` 化。
  - **GitHub Actions CI (`.github/workflows/ci.yml`)**: `ubuntu-latest` / `macos-latest` / `windows-latest` の 3 OS マトリクスを構築し、実機を持たない環境でも回帰を継続検証する。
- **Phase 2（Windows ネイティブ C / SDL3 対応 — 実装済み）**:
  - **Plan B（採用・実装済み）**: **Clang/LLVM（MSYS2 UCRT64 または llvm-mingw）必須・MSVC 非対応**。`node-api-headers` + `llvm-dlltool` による PE インポートライブラリ生成と `_WIN32` シムを実装。
  - **Plan C（MSVC `cl.exe` 対応）**: 将来選択肢として設計は用意するが **非推奨** とする。

---

## 2. Phase 1 のプラットフォーム別詳細

### 2.1 macOS (`darwin`)
- **Node-API ビルド (`native.ts`, `@kw4r3n/triad-sdl`)**:
  - `-shared -fPIC` の代わりに `-dynamiclib -undefined dynamic_lookup -fPIC` を使用し、`-pthread`（macOS では `libSystem` 内蔵のため不要、link 時は `-lm` のみ）を外す。
  - Apple Clang 互換のため `-fexcess-precision=standard` は省略する（arm64/x64 とも標準 IEEE-754 SSE2/NEON）。
  - `sanitizeLdflags` / `sanitizePkgFlags` で `-F <dir>`、`-framework <Name>` / `-weak_framework <Name>`（安全名バリデーション付き）、`-Wl,-framework,<Name>`、`.dylib`、および `@loader_path` / `@executable_path` / `@rpath` の `-rpath` を許可する（`@/tmp/resp` 等のレスポンスファイルや先頭 `-` 引数は引き続き拒否）。
- **C ランタイム (`triad_core.h`, `triad_napi.h`)**:
  - `triad_ctx_init_stack_limit` に `#elif defined(__APPLE__) && !defined(TRIAD_FREESTANDING)` を追加し、`pthread_get_stackaddr_np` / `pthread_get_stacksize_np` でスタック下限を取得する。
  - `triad_napi.h` の `<sched.h>` と `sched_yield()` を `defined(__linux__) || defined(__APPLE__)` で有効化する。
- **Wasm ツールチェーン (`wasm-build.ts`)**:
  - Apple 標準 `/usr/bin/clang` には `wasm32` ターゲットおよび `wasm-ld` が含まれないため、明示指定や環境変数（`TRIAD_WASM_CC` / `TRIAD_WASM_LD`）が無い場合は `/opt/homebrew/opt/llvm/bin` や `/usr/local/opt/llvm/bin` 等を自動探索し、未対応エラー時には `brew install llvm lld` の案内を付記する。
- **`headercheck` と LP64 型差**:
  - macOS（arm64/x64 LP64）では `uint64_t` が `unsigned long long`、一方 `zlib.h` の `uLong` 等は `unsigned long`（同じ 8 バイト）と定義されるため、`__builtin_types_compatible_p` が厳密には不一致となる。
  - ポインタ（`Ptr<u64>` は引き続き `uint64_t *` 厳格一致）・構造体・その他型はそのまま維持し、関数シグネチャの**トップレベル値渡しの `i64`/`u64`** に限り `sizeof(long) == 8` 下で `long` / `unsigned long` 互換も許容する。

### 2.2 Windows (`win32`) Phase 1 範囲（履歴）
- Phase 1 時点では、`managed` 層、`triad check` / `triad test --backend=wasm` / `triad prove` / `triad build --target=node --backend=wasm`・`--target=browser` を先行対応した。
- ネイティブ C バックエンド（`native.ts`）および `@kw4r3n/triad-sdl` は Phase 1 時点では `toolchain` / `ENOTSUP` エラーで `--backend=wasm` へ案内していたが、後続の Phase 2（§3.1）で Windows ネイティブ C・`--target=native`・`@kw4r3n/triad-sdl` フル対応へ置き換わっている。
- `splitShellFlags` は Windows 上で `\` をエスケープ文字扱いせず保持し（`C:\Program Files\LLVM\bin\clang.exe` 等を破壊しない）、`ensurePrivateCacheDirWith` は `%LOCALAPPDATA%` 既定＋Windows では POSIX `getuid`/`0o700` 権限検査をスキップ（ディレクトリ実体／非シンボリックリンク検査は維持）する。
- `runAtomicCachedCompile` の `renameSync` で Windows 特有の同時アクセス競合（`EPERM`/`EACCES`/`EBUSY`）が起きた場合は、内容アドレス済みターゲットが既に非空で存在すれば他ワーカーによる完了とみなして成功扱いとする。

---

## 3. Phase 2: Windows ネイティブ C / SDL3 対応（Plan B vs Plan C）

### 3.1 Plan B（実装済み: Clang/LLVM + `node-api-headers` + `_WIN32` シム）
1. **コンパイラ要件**:
   - **Clang/LLVM（MSYS2 UCRT64 または llvm-mingw）必須**（Windows 上の既定 C コンパイラは `clang`）。`headercheck.ts` が使う `__builtin_types_compatible_p` / `__typeof__` / `__builtin_constant_p` と `emit-c-types.ts` が使う `__builtin_*_overflow`、さらに `--target=wasm32` を単一の LLVM ツールチェーンで満たす。
2. **Node-API ヘッダ＆インポートライブラリ**:
   - `@kw4r3n/triad-compiler` に `node-api-headers` を同梱し（`@kw4r3n/triad-sdl` は `node-api-embed.ts` をフォールバック内蔵して無依存を維持）、`llvm-dlltool`（または `dlltool`）でキャッシュ内に `node-api-<arch>-<hash>.a` を生成・キャッシュして `node.exe` へリンクする。
3. **`_WIN32` C ランタイム最小シム**:
   - `triad_core.h` / `triad_napi.h` / `packages/sdl/src/addon-c.ts` に `SRWLOCK`、`SwitchToThread()`、`GetCurrentThreadStackLimits()`、`NAPI_MODULE_INIT()` による `#ifdef _WIN32` 分岐を実装済み。
4. **Windows LLP64 ABI とテスト範囲**:
   - Windows 64-bit（LLP64）では `sizeof(long) == 4` となるため、`zlib.h` の `uLong` のような `long` 依存の `*.c.d.ts` は `u32` と `u64` で Linux/macOS（LP64）と ABI が異なる。`sizeof(long) == 8` ガードにより誤って `u64` として通ることを防ぐ。
   - Windows CI（`msys2/setup-msys2@v2` UCRT64: `clang` / `lld` / `pkgconf` / `SDL3` / `zlib`）では、POSIX/ASan 専用ファイルのみを `--exclude` で除外する方式で `managed` / `wasm` / ネイティブ `c` / `--target=native`（`std/native` / `sdl/native` 含む）/ SDL3 / Audio / Display / `synth-pad` / CLI を継続検証する。なお、Linux / macOS / Windows の全 3 OS で `--target=native` および `@kw4r3n/triad-std/native` / `@kw4r3n/triad-sdl/native` が動作する。

### 3.2 Plan C（MSVC `cl.exe` 対応 — 用意するが非推奨）
将来どうしても MSVC 環境が必要になった場合の設計方針（現状は実装しない）：
- `emit-c-types.ts`: `__builtin_add_overflow` / `__builtin_sub_overflow` / `__builtin_mul_overflow` を `_MSC_VER` 向けの純 C11 幅チェック＋ `<intrin.h>`（`_mul128` 等）へ置換。
- `triad_core.h` / `triad_napi.h`: `<stdatomic.h>`（MSVC では `/std:c11 /experimental:c11atomics` 必須）および `_Alignas` / `_Thread_local`（C11 有効化または `__declspec(thread)` / `__declspec(align(64))`）と `__attribute__` 抽象化。
- `headercheck.ts`: `_Static_assert(__builtin_types_compatible_p(...))` が MSVC で利用不可のため、型一致を C11 `_Generic` マクロ群または Clang libTooling/別プローブへ全面書き換えが必要。
- `native.ts`: MSVC フラグ体系（`/LD`, `/O2`, `/I`, `/std:c11` 等）と `link.exe` 向けサニタイズ追加。
- **非推奨理由**: `headercheck.ts` の型検査精度を落とさず MSVC 対応する保守コストが極めて大きく、Windows 上でも `clang` + `lld` の導入で完全に回避可能であるため。
