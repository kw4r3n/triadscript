# TriadScript 言語機能ガイド

TriadScript（CLI: `triad` / 拡張子: `.ts`）は、TypeScript の表現力とエコシステム（npm・VS Code・標準 `tsc`）をそのまま活かしながら、**3 層構造（`managed` / `strict` / `rt`）**・**明示的な権限渡し**・**契約と自動検証（プロパティテスト / SMT 静的証明 / 変異テスト）**・**C / Wasm によるネイティブ実行**を 1 つのコードベースに統合した言語です。

すべてのファイルは標準の `.ts` として記述でき、VS Code や無改造の `tsc` で赤波線を出す独自構文を一切持ち込みません。AI が書いたコードも人間が書いたコードも、コンパイラと検証ツールによって「メモリ安全・境界安全・権限境界」を客観的に信頼できることを目指しています。

---

## 1. クイックスタート

### プロジェクト設定（`tsconfig.json`）

標準 `tsc` と `triad check` の判定を完全に一致させるため、次の厳格オプションを設定します（`allowImportingTsExtensions` を含め、`tsc --noEmit` でもそのまま検査できます）。`triad init` を実行すると、`@kw4r3n/triad-core/tsconfig.json` を `extends` する `tsconfig.json` が自動生成されます。

```json
{
  "compilerOptions": {
    "target": "ESNext",
    "module": "NodeNext",
    "moduleResolution": "NodeNext",
    "strict": true,
    "noUncheckedIndexedAccess": true,
    "exactOptionalPropertyTypes": true,
    "allowImportingTsExtensions": true,
    "noEmit": true,
    "types": []
  },
  "include": ["./**/*.ts", "./**/*.c.d.ts"]
}
```

`"types": []` とすることで、`console` や `process` などの暗黙グローバルに頼らない設計を型レベルでも明確にします。

### 最初のプログラム

アプリのエントリポイントは `main(host: HostCaps)` をエクスポートします。標準出力や乱数、ネイティブメモリ確保などの権限はすべて `host` から受け取ります。

```ts
import { f32, invariant, requires, usize, Vec, type Alloc, type HostCaps, type Ref, type Slice } from "@kw4r3n/triad-core";
import { createNodeStd } from "@kw4r3n/triad-std/node";

function sumSlice(xs: Ref<Slice<f32>>): f32 {
  "use rt";
  let acc: f32 = 0;
  for (let i: usize = 0; i < xs.length; i += 1) {
    invariant(i <= xs.length);
    acc = acc + xs.get(i);
  }
  return acc;
}

function computeTotal(alloc: Alloc, n: usize): f32 {
  "use owned";
  requires(n <= usize(10000));
  const buf = Vec.create<f32>(alloc, n);
  for (let i: usize = 0; i < n; i += 1) {
    invariant(i <= n);
    buf.push(f32(i + 1));
  }
  return sumSlice(buf);
}

export function main(host: HostCaps): number {
  const std = createNodeStd(host);
  const total = computeTotal(host.alloc, usize(10));
  std.log.info(`total=${total}`);
  return 0;
}
```

```bash
triad check app.ts
triad run app.ts
triad build --target=node --mode=app --release --strict -o dist app.ts
```

外部プロジェクトでは `npx --no -- triad`、`pnpm exec triad`、または `bun x triad` として実行します（このコンパイラモノレポ内では `pnpm run triad -- ...` を使用します）。

---

## 2. 3 層構造（The Triad）

TriadScript では 1 つのファイル・1 つの言語の中で、関数の先頭（またはファイル先頭）のディレクティブによって 3 つの実行・安全性レイヤーを使い分けます。

| レイヤー | 指定ディレクティブ | 実行先 | メモリ管理 | 主な用途 | 呼び出せる層 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **`managed`**（既定） | なし | JS（Node / Browser） | GC | CLI、HTTP、UI、テスト、オーケストレーション | `managed`, `strict`, `rt` |
| **`strict`** | `"use owned"` | C（Node-API / スタンドアロンネイティブ `--target=native`） / Wasm | 所有権 ＋ スコープ終端の決定的 Drop | パーサ、数値計算、データ構造、C FFI | `strict`, `rt` |
| **`rt`** | `"use rt"` | C / Wasm（AudioWorklet 等） | **動的確保・解放なし**（借用と値のみ） | 音声 DSP、画像ピクセル処理、高頻度カーネル | `rt` のみ |

`managed` から `strict` / `rt` を呼ぶことは自然に行えますが、逆方向（たとえば `rt` の中から GC 確保を伴う `managed` 関数や確保を伴う `strict` 関数を呼ぶこと）は静的に禁止されます。

---

## 3. `managed` 層 — 健全な TypeScript サブセット

`managed` 層は JavaScript / TypeScript の表現力や `npm` ライブラリとの互換性を保ちつつ、AI も人間も踏みやすい危険な抜け穴だけを取り除いた健全サブセットです。

### 曖昧さや型抜け穴の排除

- **禁止される構文**: `var`、`==` / `!=`、`any`（暗黙 `any` や `Function` 型を含む）、`as T` / `<T>expr` による強制キャスト（`as const` は許可）、`x!` / `x!: T` による非 null 断定、条件式での暗黙 truthiness（`if (count)` の代わりに `if (count !== 0)` と明記）、未 `await` の `Promise` 文。
- **配列・タプルの共変バグ防止**: `Dog[]` を `Animal[]` に渡して書き換えるような可変配列・タプルの共変代入は静的にエラーになります。読み取り専用なら `readonly T[]` / `readonly [...]` を使い、変更が必要なら `[...arr]` で複製します。

### 例外のない明示的エラー処理（`Result<T, E>`）

`managed` 層では `throw` と `try / catch` を禁止し、失敗し得る処理はすべて型付き直和型 `Result<T, E>` で返します。

```ts
import { Result, type Js } from "@kw4r3n/triad-core";
import { Json } from "@kw4r3n/triad-std";

export function parsePort(rawJson: string): Result<number, string> {
  const parsed = Json.parse(rawJson);
  if (parsed.kind === "err") {
    return Result.err(`JSON 解析失敗: ${parsed.error.message}`);
  }
  if (
    typeof parsed.value === "object" &&
    parsed.value !== null &&
    "port" in parsed.value &&
    typeof parsed.value.port === "number"
  ) {
    return Result.ok(parsed.value.port);
  }
  return Result.err("port フィールドが見つかりません");
}

// 外部の npm パッケージや JS 例外を捕捉したい場合は Js 権限を経由する
export function readSafe(js: Js, fn: () => string): Result<string, string> {
  const res = js.try(fn);
  if (res.kind === "err") {
    return Result.err(`${res.error.name}: ${res.error.message}`);
  }
  return Result.ok(res.value);
}
```

さらに、返された `Result<T, E>` を検査せずに捨てると静的エラー（`E2015`）として検出されるため、エラーの見落としやネイティブ資源の解放漏れを防げます（意図的に捨てる場合は `void expr` を明記します）。回復不能なバグには `panic(msg)` を用います。

### 暗黙グローバルの禁止

`console`、`process`、`fetch`、`Date`、`Math.random`、`JSON.parse`、`setTimeout` などの暗黙グローバルを直接参照することは禁止されています。これにより、モジュールを読んだだけで「この関数が何にアクセスできるか」が引数シグネチャから一目瞭然になります。

---

## 4. `strict` 層（`"use owned"`）— 所有権とゼロコスト・ネイティブ実行

`"use owned"` を付けた関数は、**JS の GC を一切使わず**、純粋なネイティブメモリ上で実行される C（Node-API / スタンドアロンネイティブ `--target=native`）またはフリースタンディング Wasm へコンパイルされます。

### 厳密な数値型とオーバーフロー保護

`strict` / `rt` ではビット幅と符号が明示された数値型を使用します。

- 整数（`number` 表現）: `i8`, `i16`, `i32`, `u8`, `u16`, `u32`, `usize`
- 浮動小数点（`number` 表現）: `f32`, `f64`
- 64 ビット整数（`bigint` 表現）: `i64`, `u64`（リテラルは `0n`, `1n`）

異なる数値型同士を暗黙に混ぜて演算・比較することはできず、`i32(x)` や `usize(n)` のような範囲検証付き変換ヘルパで明示的に揃えます（`NaN` や範囲外・非整数からのトラップを避けてクランプしたい場合は、トラップなしの飽和変換 `satI8`〜`satI64` / `satU8`〜`satU64` / `satUsize` を使い、`Math.round` 等と組み合わせます）。整数同士の `/` も禁止されており、切り捨て除算は `divTrunc(a, b)`、剰余は `rem(a, b)` を使用します。通常の算術演算はオーバーフロー時にトラップし、ラップアラウンドが必要な場面では `wrapAdd` / `wrapSub` / `wrapMul` を明示的に使います。

### データ指向コンテナ

| 型 | 特徴と用途 |
| :--- | :--- |
| `Vec<T>` | 可変長ネイティブ配列（`push`, `tryPush`, `reserve`, `pop`, `swapRemove`, `extendFromSlice`, `clear`, `borrowSlice`） |
| `Slice<T>` | 連続メモリへの境界付きビュー（`get`, `set`, `fill`, `copyFrom`, `borrowSlice`）。引数は必ず `Ref<Slice<T>>` / `Mut<Slice<T>>` |
| `OwnedStruct<T>` | ヒープ確保された可変・所有レコード（`dispose()` / `using` 対応） |
| `Pool<T>` / `Handle<T>` | O(1) 挿入・削除ができる世代タグ付きスロットプール。ダングリング参照を防止 |
| `Arena` | リニアアロケータ。`mark()` / `rewind()` / `reset()` による高速な一括確保・巻き戻し |

`u8` スライス・ベクタには `Slice<u8>.toBytes()` / `copyFromBytes(src)` や `Vec<u8>.extendFromBytes(src)` が用意されており、`managed` 側の `Uint8Array` と高速に一括コピーできます。また、`strict`/`rt` 内の `bytes("...")` は静的 UTF-8 バイト列へのゼロ確保 `Ref<Slice<u8>>` ビューを生成します。

### 所有権・ムーブ・二級借用（`Ref<T>` / `Mut<T>`）

`Vec` や `OwnedStruct` などの所有値は単一の所有権を持ちます。値として別の関数に渡すと所有権がムーブし、ムーブ後の再利用はコンパイルエラーになります。所有権を渡さずに貸し出すには、関数の引数に **二級借用（Second-class Borrows）** `Ref<T>`（共有読み取り専用）または `Mut<T>`（排他的変更可能）を書きます。

```ts
import { OwnedStruct, Vec, i32, usize, type Alloc, type Mut, type Ref, type Slice } from "@kw4r3n/triad-core";

type Accumulator = {
  total: i32;
  count: usize;
};

function addSample(acc: Mut<OwnedStruct<Accumulator>>, v: i32): void {
  "use owned";
  acc.total = acc.total + v;
  acc.count = acc.count + usize(1);
}

function meanScaled(acc: Ref<OwnedStruct<Accumulator>>, extra: Ref<Slice<i32>>): i32 {
  "use owned";
  let sum: i32 = acc.total;
  for (let i: usize = 0; i < extra.length; i += 1) {
    sum = sum + extra.get(i);
  }
  return sum;
}

export function processBatch(alloc: Alloc): i32 {
  "use owned";
  const acc = OwnedStruct.create<Accumulator>({ total: i32(0), count: usize(0) });
  const extra = Vec.filled<i32>(alloc, usize(2), i32(10));
  addSample(acc, i32(5));
  return meanScaled(acc, extra);
  // スコープ終端で acc と extra は決定的に Drop（解放）される
}
```

借用は関数引数として一時的に渡すためだけに使える（返却・変数保存・クロージャ捕捉・`async` 引数は不可）ため、ライフタイム注釈を書かずにエイリアシング安全性（`Mut<T>` の排他性）を静的に保証できます。また、ネイティブの所有値を `managed` 側へ返した場合は `using buf = Vec.create(...)`（TC39 Explicit Resource Management）または `.dispose()` で決定的に解放できます。

### 直和型・Option・単相化ジェネリクス

- **Option**: `strict` / `rt` でも特別なラッパー型は使わず、TypeScript 標準の **`T | undefined`** をそのまま使います（例: `const h = pool.insert(val); if (h !== undefined) { ... }`）。
- **タグ付きユニオン**: `kind` や `op` など、任意の `readonly` 文字列リテラルを判別子とするユニオン型を定義し、`if (cmd.op === "mute")` のように分岐できます。
- **ジェネリクス**: `strict` / `rt` のジェネリック関数は呼び出し型ごとに単相化され、ゼロオーバーヘッドでコンパイルされます。

---

## 5. `rt` 層（`"use rt"`）— リアルタイム安全とロックフリー通信

オーディオ処理やフレーム描画のホットパスでは、GC の停止はもちろん、システムコールの `malloc` / `free` すらレイテンシスパイクの原因になります。`"use rt"` 関数ではコンパイラが以下を静的に保証します。

1. **動的確保・解放の禁止**: `Vec.create` や容量拡張、ヒープオブジェクトのドロップ不可。
2. **再帰の禁止**: 直接・相互再帰を禁止し、スタック使用量を有界化。
3. **権限（`Capability`）の禁止**: ファイル I/O や外部通信などの副作用を持たない純粋なデータ変換に限定。

### ロックフリー `Ring<T>` とオーディオカーネル `rtAudioKernel`

`strict` 側で `Ring.create<Cmd>(alloc, usize(16))` を作ると、所有構造体から送信端 `tx: RingTx<Cmd>` と受信端 `rx: RingRx<Cmd>` を取り出せます。`rx` をオーディオカーネルの状態に含めれば、`managed` / UI スレッドからロックフリー・アロケーションゼロでリアルタイムスレッドへコマンドを送れます。

```ts
import {
  OwnedStruct,
  Ring,
  f32,
  f64,
  rtAudioKernel,
  usize,
  type Alloc,
  type Mut,
  type RingRx,
  type RingTx,
  type Slice,
} from "@kw4r3n/triad-core";
import { sin, tanh } from "@kw4r3n/triad-std/detmath";

type SynthState = {
  phase: f64;
  phaseInc: f64;
  muted: boolean;
  readonly rx: RingRx<f64>;
};

type ToneBundle = {
  readonly tx: RingTx<f64>;
  readonly state: OwnedStruct<SynthState>;
};

export function renderTone(
  state: Mut<OwnedStruct<SynthState>>,
  out: Mut<Slice<f32>>,
  frames: usize,
): void {
  "use rt";
  while (true) {
    const nextFreq = state.rx.pop();
    if (nextFreq === undefined) break;
    state.phaseInc = nextFreq / 48000.0;
  }
  for (let i: usize = 0; i < frames && i < out.length; i += 1) {
    const sample = state.muted ? 0.0 : tanh(sin(6.283185307179586 * state.phase) * 0.5);
    out.set(i, f32(sample));
    let p = state.phase + state.phaseInc;
    if (p >= 1.0) p -= Math.floor(p);
    state.phase = p;
  }
}

export const toneKernel = rtAudioKernel(renderTone);

export function createToneRing(alloc: Alloc): OwnedStruct<ToneBundle> {
  "use owned";
  const { tx, rx } = Ring.create<f64>(alloc, usize(16));
  const state = OwnedStruct.create<SynthState>({
    phase: 0.0,
    phaseInc: 440.0 / 48000.0,
    muted: false,
    rx,
  });
  return OwnedStruct.create<ToneBundle>({ tx, state });
}
```

`@kw4r3n/triad-std/detmath` は `sin` / `cos` / `tan` / `atan` / `atan2` / `exp` / `log` / `log10` / `pow` / `tanh` を `"use rt"` で提供しており、JS・C・Wasm の 3 環境すべてで決定論的な IEEE-754 結果を返します。`rtAudioKernel` で登録したカーネルは、同じコードのままブラウザの `AudioWorklet`（`@kw4r3n/triad-audio/web`）でもデスクトップの SDL3 音声出力（`@kw4r3n/triad-audio/sdl`）でも動作します。

---

## 6. 権限渡し・標準ライブラリ・並列アイソレート

### 明示的権限（Capability）と決定論的テストダブル

コンパイラ組み込みの基本権限は `Alloc`（ネイティブメモリ確保）、`Ffi`（C FFI）、`Js`（JS 例外境界）、`Spawn`（並列アイソレート）の 4 つ＋汎用 `Capability` マーカーのみです。ファイルやネットワーク等の具体的な I/O はパッケージに分離されています。

- **`@kw4r3n/triad-std`**: `Fs`（`readLink`・一括走査 `walk` / `walkAsync` / `walkColumns` / `walkColumnsAsync` / `WalkColumns` / `WalkKind` / `WalkError`・POSIX `mode`/`uid`/`gid` 付き `FileStat`）、`Proc`, `Clock`, `Random`, `Log`, `HttpClient`, `Net`, `Hash`, `Compress`, `Json`, `Url`, `Utf8`
  - 本番用生成: `@kw4r3n/triad-std/node`（`createNodeStd`, `createNodeHash`, `createNodeCompress` 等）、`@kw4r3n/triad-std/browser`（`createBrowserStd`）、および `--target=native` 向け `@kw4r3n/triad-std/native`（ファイル・環境変数・時刻・標準出力・子プロセス・`use rt` バイト列/引数ヘルパ）
  - テスト用偽物（Fake）: `FakeFs`, `FakeProc`, `FakeClock`, `SeededRandom`, `MemoryLog`, `FakeNet`, `FakeHash`, `FakeCompress`, `createFakeStd`
- **`@kw4r3n/triad-audio` / `@kw4r3n/triad-display` / `@kw4r3n/triad-sdl`**: クロスプラットフォームの音声・2D 描画権限と SDL3 バインディング（音声は `openDevice(config) -> AudioDevice` で実サンプルレート等を確定してから `openStream(...)` を開く 2 段階ライフサイクル）
  - ブラウザ向け: `@kw4r3n/triad-audio/web`（AudioWorklet）、`@kw4r3n/triad-display/web`（HTML Canvas）
  - デスクトップ向け: `@kw4r3n/triad-audio/sdl` / `@kw4r3n/triad-display/sdl`（Node-API SDL3）、および `--target=native` 向け `@kw4r3n/triad-sdl/native`（ウィンドウ・イベント・IME・2D 描画・テクスチャ）
  - ヘッドレス検証用: `FakeAudio` / `FakeDisplay`（CI やユニットテストで OS デバイス不要・決定的検証）

### 並列アイソレート（`Spawn.isolate` & `Port<S, R>`）

重い処理や独立したワーカーは `host.spawn.isolate(workerFn, ...args)` で別アイソレート（Node Worker / Web Worker）として起動し、型付き双方向チャネル `Port<S, R>` で通信できます。ポート越しの型には `Send` 制約が課され、借用や生ポインタ、他の `Capability`、クロージャがスレッド境界を越えて共有されるのを防ぎます。`RingTx` / `RingRx` や `Vec` / `OwnedStruct` などの所有ハンドルは安全に所有権移動（transfer）できます。

---

## 7. 契約・テスト・SMT 静的証明・変異テスト

TriadScript は「仕様の記述」「網羅テスト」「数学的証明」「テストの品質監査」を言語と CLI に統合しています。

### 契約（`requires` / `ensures` / `invariant`）

```ts
import { divTrunc, ensures, invariant, requires, usize, type Ref, type Slice } from "@kw4r3n/triad-core";

export function binarySearchHit(xs: Ref<Slice<usize>>, target: usize): usize {
  "use rt";
  requires(xs.length >= usize(1));
  ensures((idx: usize) => idx < xs.length);

  let lo: usize = usize(0);
  let hi: usize = xs.length - usize(1);
  while (lo < hi) {
    invariant(lo <= hi && hi < xs.length);
    const mid: usize = divTrunc(lo + hi, usize(2));
    if (xs.get(mid) < target) {
      lo = mid + usize(1);
    } else {
      hi = mid;
    }
  }
  return lo;
}
```

関数の先頭に `requires` / `ensures`、ループの先頭に `invariant` を書きます。契約は純粋で決定論的な式に限定され、開発ビルドでは実行時チェックとして動作します。

### コロケートテスト・プロパティテスト・メモリ予算

モジュール内のトップレベルに `test(name, (t) => ...)` を併置できます（通常ビルドでは自動的に除去されます）。

- **差動テスト**: `triad test --backend=both file.ts` で C バックエンドと Wasm バックエンドの双方で同じテストを実行し、挙動の完全一致を検証します。
- **プロパティテスト（`t.forAll`）**: 引数の型情報からテストデータを自動生成・実行し、失敗時は最小の反例へ自動縮小（shrinking）します。
- **リアルタイム確保ゼロ検証**: `t.withAllocBudget(0, () => ...)` により、対象処理中にネイティブ確保が 1 バイトも起きないことをテストで保証できます。

```ts
import { test, type Ref, type Slice, type Test, type u8 } from "@kw4r3n/triad-core";
import { parseLogBuffer } from "./parse.ts";

test("parseLogBuffer preserves total byte invariant", (t: Test) => {
  t.forAll(
    (buf: Ref<Slice<u8>>) => {
      let stats = parseLogBuffer(buf);
      t.withAllocBudget(0, () => {
        stats = parseLogBuffer(buf);
      });
      t.eq(stats.totalBytes, buf.length);
      t.ok(stats.lines <= stats.totalBytes);
    },
    { runs: 50 },
  );
});
```

### SMT 静的証明（`triad prove`）と検査除去ビルド（`--release`）

`triad prove --strict file.ts` を実行すると、Z3 / cvc5 SMT ソルバが `strict` / `rt` 関数内の配列境界、整数オーバーフロー、0 除算、シフト量、`requires` / `ensures` / `invariant` を数学的に検証します。

- 反例が見つかれば具体的な入力値（counterexample）を報告します。
- 証明が通ったチェックは、`triad build --release` 時に **実行時チェックごと安全に削除** され、安全性を損なわず最大限の実行速度を引き出します。

### 変異テスト（`triad mutate`）

`triad mutate --fail-on-survived file.ts` は、対象コードの演算子や境界条件に意図的なバグ（ミュータント）を注入し、既存の `test(...)` スイートで確実に検出（kill）できるかを検証します。生き残ったミュータントには具体的な反例・証人生成も行われ、テストの穴を可視化します。

---

## 8. C FFI と `"use unsafe"`（C バックエンド / `--target=native`）

既存の C ライブラリ（zlib、SQLite、システム API 等）は、`*.c.d.ts` ファイルに `declare module "c:<pkg>:<header>"` またはローカル同梱シム `declare module "c:local:<header>[:<source>[:<pkg1,pkg2>]]"` として型宣言するだけで直接呼び出せます。

- **C ヘッダ自動照合**: コンパイラが `pkg-config` とシステムの C コンパイラを用いて、`*.c.d.ts` の関数シグネチャ・定数・`CStruct<T>` レイアウトが本物の C ヘッダと一致するかをコンパイル時に検証します。
- **Unsafe 隔離**: 生ポインタ `Ptr<T>` / `ConstPtr<T>`（`Ptr.cstr`、`Ptr.ofSlice`、`Ptr.ofConstSlice`、`Ptr.box` 等）や C 関数の直接呼び出しには、関数先頭への `"use unsafe"` 指定と `Ffi` 権限が必須です。
- **RAII による確実な解放**: `CHandle<T>` や `using r = Resource.own(ptr, freeFn)` / `Resource.ownWith(val, ffi, cleanupFn)` を使うことで、早期 `return` やエラー分岐があっても C リソースのリークを防ぎます。
- **C コールバック連携**: `cfn(rtFn)` で `"use rt"` 関数を C の関数ポインタとして渡し、`cCallRt` で RT コンテキストから安全に C 関数を呼び出せます。
- **スタンドアロン実行バイナリ (`--target=native`)**: Node.js を介さず単一ネイティブバイナリを生成できます。`main(alloc?, ffi?, args?)`（`"use owned"` または `"use rt"`、戻り値 `i32 | void | never`）をエクスポートしてください。

（実例: [examples/gzlog/zlib.c.d.ts](../examples/gzlog/zlib.c.d.ts) および [examples/gzlog/zlib.ts](../examples/gzlog/zlib.ts)）

---

## 9. CLI・MCP 連携・サンプル・ベンチマーク

### 主な `triad` コマンド

コンパイラバージョンは `triad --version`（`-V`、`--json` 対応）で確認できます。

| コマンド | 役割 |
| :--- | :--- |
| `triad init [dir] [--mcp] [--force] [--json]` | `tsconfig.json` / `main.ts` / `package.json` / `.npmrc` / `.mcp.json`（`--mcp` 指定時）の雛形生成 |
| `triad check [--fix] [--json]` | 型・層・所有権・契約・C ヘッダの統合静的検査（`--fix` で自動修正） |
| `triad test [--backend=c\|wasm\|both] [--all] [--filter=...] [--json]` | コロケートテストと `t.forAll` の実行 |
| `triad prove [--strict] [--all] [--no-cache] [--timeout=<ms>] [--json]` | SMT ソルバによる静的証明・反例検出 |
| `triad mutate [--fail-on-survived] [--all] [--exclude=<path>] [--no-cache] [--timeout=<ms>] [--json]` | 単一ビルド変異テストによるテスト網羅性監査 |
| `triad build --target=node\|browser\|native --mode=lib\|app [--backend=c\|wasm] [--release] [--strict] [--no-cache] [--timeout=<ms>] [--json] -o <dir>` | ライブラリ・アプリ・スタンドアロンバイナリのビルド（`--release` で証明済みチェック除去） |
| `triad preview [dir] [--port=<n>\|-p <n>] [--host=<addr>] [--json]` | ブラウザ向けビルドを COOP/COEP ヘッダ付きで配信 |
| `triad run [--target=node\|native] [--backend=c\|wasm] [--release] [--strict] [--no-cache] [--timeout=<ms>] [--json] <entry.ts> -- <args...>` | キャッシュ付き即時ビルド＆実行 |
| `triad query [--json]` | シンボル・層・Capability・決定性メタデータの抽出 |
| `triad explain <CODE...> [--json]` | エラーコード（`E*`）・トラップコード（`T*`）の解説と対処法表示 |
| `triad mcp` | AI エディタ・エージェント向けの stdio JSON-RPC 2.0 MCP サーバ起動 |

### サンプルアプリケーション

- **[examples/gzlog](../examples/gzlog)**: `zlib` C FFI + `Resource` + `FakeFs`/`FakeClock`/`MemoryLog` + `t.forAll` による CLI gzip ログ解析ツール
- **[examples/web-synth](../examples/web-synth)**: `rtAudioKernel` + `Ring` + `Spawn.isolate` + `@kw4r3n/triad-std` HTTP サーバ＆ブラウザ `AudioWorklet` シンセサイザ
- **[examples/synth-pad](../examples/synth-pad)**: 同じ `dsp.ts` / `core.ts` をブラウザ（Canvas + Web Audio）とデスクトップ（SDL3 ウィンドウ + SDL3 オーディオ）の双方で動かすクロスプラットフォームアプリ

### 実行性能

非 CI ベンチマーク（[bench/workloads/README.md](../bench/workloads/README.md)）における `rust-same`（同レイアウト Rust `-C opt-level=3`）比の実測では、**C `--release` が `0.92x`–`1.15x`、Wasm `--release` が `0.96x`–`1.26x`** と、TypeScript 構文のままネイティブ／Rust 級の速度を達成しています。
