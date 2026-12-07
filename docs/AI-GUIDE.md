# TriadScript AI Coding & Verification Guide

Practical reference for **AI agents writing and verifying TriadScript applications and libraries (`.ts`)**. For compiler development guardrails, see [AGENTS.md](../AGENTS.md); for the human-oriented Japanese language tour, see [LANGUAGE.md](LANGUAGE.md).

## 0. Live Sources of Truth (Query Instead of Guessing)

- **MCP Resources** (when connected to `triad mcp`):
  - `triad://core-types` — normative `@kw4r3n/triad-core` TypeScript definitions (`packages/core/src/index.ts`)
  - `triad://diagnostics` — complete JSON catalog of diagnostics (`E1001`–`E7003`) and runtime traps (`T001`–`T015`)
- **CLI Inspection**:
  - `pnpm run triad -- explain <CODE>` — exact cause and remediation for any `E*` / `T*` code
  - `pnpm run triad -- query --json <file.ts>` — declared symbols, resolved types, layers, `Capability` requirements, and `strict`/`rt` determinism

---

## 1. Project Setup (Required `tsconfig.json` / `E7003`)

TriadScript uses **`.ts` files everywhere** (only C FFI ambient declarations use `*.c.d.ts`) so unmodified `tsc` and `triad check` agree. Missing or conflicting `tsconfig.json` options trigger `E7003`:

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

- Do **not** disable any `strict` sub-flag (`noImplicitAny`, `strictNullChecks`, `strictFunctionTypes`, etc.).
- If specifying `"lib"` explicitly, include `"ESNext.Disposable"` (for `using` / `Symbol.dispose`). `"types": []` blocks implicit ambient global types.

---

## 2. The Three Layers & Directive Rules

| Layer | Directive | Allowed Placement | Target | Core Constraints |
| :--- | :--- | :--- | :--- | :--- |
| **`managed`** (default) | *(none)* | — | JS (Node / Browser) | Sound TS subset; explicit capabilities required |
| **`strict`** | `"use owned"` | File top or top of a named top-level `function` | C (Node-API) / Wasm | Native types only; ownership / second-class borrows; flat deterministic Drop |
| **`rt`** | `"use rt"` | File top or top of a named top-level `function` | C / Wasm (`AudioWorklet`, etc.) | `strict` rules **plus no alloc/free, no recursion, no `Capability`** |
| *(modifier)* | `"use unsafe"` | Top of a named top-level `strict`/`rt` `function` only | **C backend only** (`E4009`) | Allows `Ptr<T>`, `ConstPtr<T>`, `CHandle`, C FFI calls |

- **Call Hierarchy (`E4001`)**: Only `managed -> strict -> rt` is allowed. `rt -> strict`, `rt -> managed`, and `strict -> managed` are forbidden.
- **Placement Rules (`E1009`)**: `"use owned"` / `"use rt"` may appear at most once at file top or at the top of a named top-level `function` declaration. A `"use rt"` file cannot downgrade a function to `"use owned"`. `"use unsafe"` is forbidden at file top, in `managed` functions, and in arrows/methods.

---

## 3. `managed` Layer: Differences & Bans vs. Standard TypeScript

| Disallowed Pattern | Code | Required Alternative |
| :--- | :--- | :--- |
| `var` declarations | `E1001` | `const` or `let` (auto-fixable via `triad check --fix`) |
| `==` / `!=` | `E1002` | `===` / `!==` |
| `any` (explicit, implicit, external, or `Function`) | `E1004` | Concrete types, generics, or `unknown` + narrowing |
| Type assertions (`as T` / `<T>expr`) | `E1005` | Control-flow narrowing, `Json.parse`, numeric helpers `i32(x)`, etc. (`as const` allowed) |
| Postfix `x!` / definite assignment `x!: T` | `E1006` | `if (x !== undefined)`, `x ?? fallback`, explicit initialization |
| `throw` / `try` / `catch` | `E1007` | `Result.ok(v)` / `Result.err(e)`, `panic(msg)` for bugs, `js.try` / `js.tryAsync` for JS exceptions |
| Unawaited `Promise` expression statement | `E2002` | `await expr` or `return` |
| Non-boolean condition (implicit truthiness) | `E2004` | Explicit `boolean` check (`x !== 0`, `s.length > 0`, `v !== undefined`) |
| Covariant mutable array/tuple or stripping `OwnedStruct` `readonly` | `E2005` | `readonly T[]` / `readonly [...]`, copy with `[...arr]`, preserve `readonly` |
| **Unused `Result<T, E>` value** | `E2015` | Inspect `res.kind`, `return` it, or explicitly discard with `void expr` (no auto-fix) |
| Ambient / non-deterministic globals | `E5001` | Pass explicit `Capability` parameters or `@kw4r3n/triad-std` APIs |
| Top-level `let`/`var`/`using`/Capability bindings | `E5002` | Immutable non-Capability `const` only; pass state and capabilities as parameters |
| Minting/forging Capabilities or importing `@kw4r3n/triad-core/internal` | `E5003` | Accept injected capabilities (in `test(...)`, use `t.alloc()`, `t.js()`, `t.ffi()`, `t.spawn()`, `createFakeSpawn()`) |

- **Banned Ambient Globals (`E5001`)**: `console`, `process`, `fetch`, `globalThis`, `window`, `document`, `setTimeout`, `setInterval`, `setImmediate`, `queueMicrotask`, `Date`, `performance`, `crypto`, `eval`, `Function`, `require`, `XMLHttpRequest`, `WebSocket`, `localStorage`, `sessionStorage`, `Math.random`, `JSON.parse`.
- **`Result<T, E>` Shape**: `{ readonly kind: "ok"; readonly value: T } | { readonly kind: "err"; readonly error: E }` (no `.unwrap()`; branch on `res.kind === "err"`).

---

## 4. `strict` / `rt` Layer Cheat Sheet

### 4.1 Exact Numeric Types & Arithmetic (`E2003`, `E2007`, `E2008`)
- **Types**: `i8`, `i16`, `i32`, `u8`, `u16`, `u32`, `usize`, `f32`, `f64` (`number` in TS), and `i64`, `u64` (`bigint` in TS, literals `0n`, `1n`).
- **No Mixed Arithmetic (`E2003`)**: Binary arithmetic, comparisons, bitwise ops, and equality require exact matching width and signedness. Convert explicitly via range-checked helpers `i32(x)`, `usize(n)`, `f32(x)`, `f64(x)`, `u64(n)`, etc. (invalid/out-of-range traps `T003`), or trap-free saturating integer helpers `satI8`..`satUsize` (`NaN` -> `0`, clamps to target bounds, truncates floats toward zero; compose with `Math.round`/`Math.floor`/`Math.ceil` for rounding).
- **Integer Division (`E2007`)**: `/` is forbidden on integer types; use `divTrunc(a, b)` and `rem(a, b)` (div/rem by 0 traps `T007`). Standard `+`/`-`/`*` check for overflow (`T001`); use `wrapAdd`/`wrapSub`/`wrapMul` when wrapping is intended.

### 4.2 Native Types, Containers & `u8` Bulk Byte Transfers
- **Allowed Types (`E4002`)**: Numeric types, `boolean`, `undefined`, string literals / literal unions, Copy records (plain `strict`/`rt` record fields must be `Copy`; use `OwnedStruct.create<T>({ ... })` for owned aggregates or separate `using` bindings), `Result<T, E>`, `OwnedStruct<T>`, `Vec<T>`, `Slice<T>`, `Pool<T>` / `Handle<T>`, `Arena` / `ArenaBuf<T>` / `ArenaMark`, `RingTx<T>` / `RingRx<T>`, `CHandle<T>`.
- **Option & Tagged Unions**:
  - Option is **unified on `T | undefined`** (no wrapper type; narrow with `x !== undefined`).
  - Tagged unions support **any `readonly` string literal discriminant** (e.g., `kind`, `op`, `tag`, `type`).
- **Generics**: Monomorphized per instantiation (max 64 per function); polymorphic recursion is forbidden (`E4010`).
- **Containers**:
  - `OwnedStruct.create<T>(init)` — owned mutable native record (`dispose()` / `using`).
  - `Vec.create<T>(alloc, cap)` / `Vec.filled<T>(alloc, len, val)` — `push`, `tryPush`, `reserve`, `pop`, `swapRemove`, `extendFromSlice`, `clear`, `borrowSlice`.
  - `Pool.create<T>(alloc, cap)` — generation-tagged slot pool (`insert` returns `Handle<T> | undefined`; `get`, `set`, `remove`, `has`, `firstHandle`, `nextHandle`; stale handle traps `T011`).
  - `Arena.create(alloc, bytes)` — `alloc<T>(len, init)` (`ArenaBuf<T> | undefined`), `view(buf)` (`Slice<T>`), `mark()` (`ArenaMark | undefined`), `rewind(mark)`, `reset()` (stale use traps `T012`).
  - `Ring.create<T>(alloc, cap)` — lock-free SPSC queue. `cap` must be a power of 2 in `1..2^31` (`T014`). Destructure `const { tx, rx } = Ring.create<Cmd>(alloc, usize(16))`; both `RingTx<T>` and `RingRx<T>` are `Send`.
  - **Fixed-capacity / multi-lane buffer idiom** (while `FixedArray<T, N>` is deferred): pre-allocate a flat `Vec.filled<T>(alloc, count * stride, init)` (or one `Vec<T>` per SoA field) inside an `OwnedStruct<State>` and slice/index lanes by `slot * stride + idx` (`borrowSlice` for `"use rt"` helpers), or use `Arena.alloc<T>(len, init)` for transient frame buffers.
- **`u8` Bulk Transfers & Static Bytes (`managed` <-> `strict`)**:
  - `bytes("...")` (`strict`/`rt` only) — creates a read-only zero-allocation temporary `Ref<Slice<u8>>` view of static UTF-8 bytes in `.rodata` (pass to helpers taking `Ref<Slice<u8>>`, `Vec.extendFromSlice`, `Slice.copyFrom`, etc.).
  - `Slice<u8>.toBytes(): Uint8Array<ArrayBuffer>` / `Slice<u8>.copyFromBytes(src: Uint8Array): void`
  - `Vec<u8>.extendFromBytes(src: Uint8Array): void`
  - **TS 7 TypedArray note**: TS 7 distinguishes `Float32Array<ArrayBuffer>` / `Uint8Array<ArrayBuffer>` from `ArrayBufferLike`; annotate freshly-allocated TypedArray return types with `<ArrayBuffer>` when callers pass them to browser APIs such as `AudioBuffer.copyToChannel` or `Blob`.

### 4.3 Ownership & Second-Class Borrows (`E3001`–`E3008`)
- **Move Semantics**: Passing or assigning owned values (`Vec`, `Pool`, `Arena`, `OwnedStruct`, `RingTx`/`RingRx`, `CHandle`, or structs containing them) moves ownership; reuse triggers `E3001`. Moving an outer owned variable inside a loop is `E3002`; partial moves are `E3003`; storing owned values in managed arrays/Map/Set/objects/classes or capturing in closures is `E3007`.
- **Second-Class Borrows (`Ref<T>` / `Mut<T>`)**:
  - Valid **only as top-level parameter types of non-`async`, non-generator functions** (cannot be returned, stored in locals/fields, defaulted, or captured by closures, `E3004`).
  - `Slice<T>` parameters must be written as `Ref<Slice<T>>` or `Mut<Slice<T>>`. Temporary borrows from `borrowSlice` / `arena.view` / `ptr.slice` / `ptr.borrow` / `Resource.borrow` cannot be bound to locals; pass them directly to a helper taking `Ref<...>` / `Mut<...>` or use as a method receiver.
  - Overlapping `Mut<T>` with another `Ref<T>` or `Mut<T>` on the same root is `E3005` (runtime overlapping slices trap `T013`). Mutating or passing `Ref<T>` as `Mut<T>` is `E3006`.
- **Managed Cleanup**: Dispose returned native handles via `using` / `await using` or `.dispose()`; using a moved or disposed handle in `managed` traps `T008`.

### 4.4 Deterministic Math & `rt` Restrictions
- **Built-in Deterministic Subset**:
  - `Math`: `abs`, `sqrt`, `floor`, `ceil`, `trunc`, `round`, `sign`, `min`, `max`, `PI`, `E`
  - `Number`: `isFinite`, `isNaN`, `isInteger`, `MAX_SAFE_INTEGER`, `MIN_SAFE_INTEGER`, `EPSILON`, `POSITIVE_INFINITY`, `NEGATIVE_INFINITY`, `NaN`, `MAX_VALUE`, `MIN_VALUE`
- **Transcendental Functions** (`sin`, `cos`, `tan`, `atan`, `atan2`, `exp`, `log`, `log10`, `pow`, `tanh`): import from `@kw4r3n/triad-std/detmath` (`"use rt"`).
- **Additional `rt` Rules**:
  - No allocation, growth, or heap drops (`E4004`); operate on pre-allocated `Mut<Slice<T>>`, `RingRx<T>`, etc.
  - No direct or mutual recursion (`E4005`). No `Capability` parameters or values (`E4006`).
  - Audio kernels: pass a top-level non-generic safe `"use rt"` function `(state: Mut<S> | S, out: Mut<Slice<f32>>, frames: usize) => void` to `rtAudioKernel(render)` (`S` must be `Native & Send` without raw pointers/`CHandle`/`ArenaBuf`/owned `Result`, `E2013`).

### 4.5 C FFI & `"use unsafe"` (`--backend=c` Only)
- **Declarations**: Put `declare module "c:<pkg>:<header>" { ... }` or `declare module "c:local:<header>[:<source>[:<pkg1,pkg2>]]" { ... }` (local/bundled C shims resolved relative to the `*.c.d.ts` directory; pull across directories via `/// <reference path="./shim.c.d.ts" />`) in `*.c.d.ts` (no top-level `import`/`export`, `E7002`). Verified against real headers at compile time via `pkg-config` + `cc` (`headercheck`, `E2009`). Named imports only; no re-exports, `import * as`, or default imports.
- **Primitives**: `CType<Name>`, `CStruct<T>`, `Ptr<T>`, `ConstPtr<T>` (`Ptr.box`, `Ptr.null`, `Ptr.sizeOf`, `Ptr.cstr` for static NUL-terminated UTF-8 strings, `Ptr.ofSlice` for mutable `Vec`/`Mut<Slice>` borrows, `Ptr.ofConstSlice` for read-only `Vec`/`Slice`/`bytes(...)`), `CHandle<T>` (`CHandle.create`, `.get()`, `.dispose()`), `cfn(rtFn)`, `cCallRt(cFn, ...args)`.
- **Scoped Cleanup**: `using r = Resource.own(val, cleanupFn)` or `Resource.ownWith(val, ctx, cleanupFn)` (`Resource<T>` is restricted to `using` local bindings, `E3004`).

---

## 5. Capabilities, Entrypoints & Standard Packages

- **App Entrypoint (`triad build --mode=app` / `triad run`, `E2014`)**:
  - **Node / Browser (`--target=node|browser`)**:
    ```ts
    export function main(host: HostCaps): number | void { ... } // or async
    ```
    `HostCaps`: `{ readonly alloc: Alloc; readonly spawn: Spawn; readonly js: Js; readonly ffi?: Ffi; readonly audioWorklet?: RtAudioWorkletHost; readonly args: readonly string[] }`.
  - **Standalone Native (`--target=native --mode=app` / `triad run --target=native`, C backend, zero Node.js)**:
    ```ts
    export function main(alloc: Alloc, ffi: Ffi, args: Ref<Slice<u8>>): i32 { "use owned"; ... }
    ```
    Accepts 0..3 unique top-level parameters from `Alloc`, `Ffi`, and `Ref<Slice<u8>>` (NUL-delimited UTF-8 `argv[1..argc-1]`), returning `i32 | void | never`. (`"use rt"` allowed when no `Capability` params are taken.)
- **Parallel Isolates (`Spawn`)**: `host.spawn.isolate(workerFn, ...args)` / `isolateWithAlloc(alloc, workerFn, ...args)` returns `Port<S, R>` (`send`, `recv`, `close`, `dispose`). `workerFn` must be a direct reference to a non-generic top-level `managed` function (`E2011`). Crossing types must satisfy `Send`, and `Port<S, R>` message types cannot include `undefined` (`E2010`).
- **Package Exports**:
  - `@kw4r3n/triad-core`: numeric types/casts (`satI8..satUsize`), `bytes`, `Result`, `OwnedStruct`, `Vec`, `Pool`, `Arena`, `Ring`, `Ptr`, `ConstPtr`, `CHandle`, `Resource`, `cfn`, `cCallRt`, `rtAudioKernel`, `requires`, `ensures`, `invariant`, `panic`, `test`, `createFakeSpawn`, `Alloc`/`Ffi`/`Js`/`Spawn`/`Port`/`HostCaps`.
  - `@kw4r3n/triad-std`: types `Fs`, `Proc`, `Clock`, `Random`, `Log`, `HttpClient`, `Net`; pure helpers `Json.parse`/`stringify`, `Url.parse`/`format`; test doubles `FakeFs`, `FakeProc`, `FakeClock`, `SeededRandom`, `MemoryLog`, `FakeNet`, `createFakeStd`.
  - `@kw4r3n/triad-std/node`: `createNodeStd(host)`, `createNodeFs`, `createNodeProc`, `createNodeClock`, `createNodeRandom`, `createNodeLog`, `createNodeHttpClient`, `createNodeNet`.
  - `@kw4r3n/triad-std/browser`: `createBrowserStd(host)`, `createBrowserClock`, `createBrowserRandom`, `createBrowserLog`, `createBrowserHttpClient`.
  - `@kw4r3n/triad-std/detmath`: `sin`, `cos`, `tan`, `atan`, `atan2`, `exp`, `log`, `log10`, `pow`, `tanh` (`"use rt"`).
  - `@kw4r3n/triad-std/native`: standalone native (`--target=native`, C backend) OS utilities & `"use rt"` byte/CLI helpers (`readFile`, `writeFile`, `writeFileAtomic`, `fileExists`, `isDirectory`, `mkdirAll`, `removeFile`, `getEnv`, `getCwd`, `writeStdout`, `writeStderr`, `flushStdout`, `flushStderr`, `monotonicNowNs`, `monotonicNowMs`, `wallTimeMs`, `sleepMs`, `runCommand`, `spawnDetached`, `argsCount`, `argRange`, `bytesEqual`, `bytesStartsWith`, `joinPath`, `pushNulArg`).
  - `@kw4r3n/triad-sdl/native`: standalone native (`--target=native`, SDL3 C backend) window/event/IME/2D renderer/texture bindings (`openWindow`, `closeWindow`, `pollEvent`, `waitEventTimeout`, `copyEventText`, `readEventText`, `wakeEventType`, `pushWakeEvent`, `emptyWakePayload`, `startTextInput`, `stopTextInput`, `isTextInputActive`, `setTextInputArea`, `clearComposition`, `getWindowSize`, `getWindowPixelSize`, `getDisplayScale`, `setWindowTitle`, `setWindowSize`, `setWindowMinimumSize`, `setSystemCursor`, `captureMouse`, `getClipboardText`, `setClipboardText`, `setDrawBlendMode`, `clear`, `fillRect`, `fillRoundedRect`, `drawRoundedPanel`, `strokeRect`, `drawLine`, `setClipRect`, `clearClipRect`, `present`, `createTexture`, `destroyTexture`, `setTextureBlendMode`, `setTextureScaleMode`, `updateTexture`, `updateTextureRect`, `setRenderTarget`, `resetRenderTarget`, `renderTexture`, `renderTextureFull`, `rawWindowPtr`, `rawRendererPtr`, `rawTexturePtr`, `zeroRawPtr`, `defaultWindowOptions`, `hasModShift`, `hasModCtrl`, `hasModAlt`, `hasModGui`, `hasModCaps`, `hasModNum`, `hasModLAlt`, `hasModRAlt`, `hasModMode`; events include `renderTargetsReset`, `renderDeviceReset`).
  - `@kw4r3n/triad-audio` / `/web` / `/sdl`: `Audio`, `AudioStream`, `FakeAudio`, `createWebAudio`, `createSdlAudio`.
  - `@kw4r3n/triad-display` / `/web` / `/sdl`: `Display`, `DisplaySurface`, `FakeDisplay`, `createWebDisplay`, `createSdlDisplay`.

---

## 6. Contracts, Testing & Verification Loops (CLI / `triad mcp`)

### 6.1 Contracts & Tests
- **Contracts (`E6001`, `E6002`)**: Leading `requires(cond)` / `ensures((r: ReturnType) => ...)` (`E2006`) at function top; `invariant(cond)` at loop body top. Expressions must be pure and deterministic (no mutations, `Mut<T>` calls, `await`, `Capability`, `panic`, C FFI, or `t.forAll`).
- **Tests (`E6003`, `E6004`)**: Top-level `test("name", (t: Test) => { ... })` (`async` supported).
  - Assertions: `t.ok(cond)`, `t.eq(a, b)`, `t.eqSlice(a, b)`, `t.traps("T002", fn)`, `t.trapsAsync("T006", asyncFn)`.
  - Allocation checks: `t.allocStats()`, `t.withAllocBudget(0, () => ...)`.
  - Capabilities: `t.alloc()`, `t.js()`, `t.ffi()` (`--backend=c` only), `t.spawn()`.
  - Property testing: `t.forAll((x: i32, ...) => ..., { runs?, seed?, maxRejections? })` (inline synchronous non-generic function literal with explicit generatable parameter annotations).

### 6.2 Recommended CLI Verification Loop
```bash
pnpm run triad -- init --mcp --force                                  # Scaffold tsconfig.json, main.ts, scripts
pnpm run triad -- check --json <file.ts>                              # P1-P4 static checks (supports --fix)
pnpm run triad -- test --backend=both --all --json <file.ts>          # Differential C + Wasm test run
pnpm run triad -- prove --strict --json <file.ts>                     # Z3/cvc5 SMT proofs (--all / --no-cache / --timeout=<ms>)
pnpm run triad -- mutate --fail-on-survived --json <file.ts>          # Mutation testing + witness search (--all / --no-cache / --timeout=<ms>)
pnpm run triad -- build --target=node --mode=app --release --strict -o dist <entry.ts>
pnpm run triad -- build --target=native --mode=app --release --strict -o dist <entry.ts>
pnpm run triad -- preview dist-web                                    # Serve browser build with COOP/COEP headers
pnpm run triad -- run [--target=node|native] [--backend=c|wasm] [--release] [--strict] <entry.ts> -- <app-args...>
```

### 6.2.1 JSON Output Schemas (`prove` & `mutate`) and Fix Loops

With `--json` each line is one JSON object (NDJSON) discriminated by `kind`. Diagnostics (`kind: "diagnostic"`) are emitted first.

**`prove`**
- `{ kind: "prove-fn", file, fn, layer, solver, cached, obligations: [{ kind, label, range, status, counterexample? }], summary: { proved, failed, unknown, timeout }, remainingRtTrapSites? }` — `status` is `proved | failed | unknown | timeout`.
- `{ kind: "prove-summary", solver, functions, proved, failed, unknown, timeout, cached, skipped? }` — exit `1` when `failed > 0` (or `unknown`/`timeout` with `--strict`).
- MCP `triad_prove` returns one object: `{ ok, file, diagnostics, solver, functions, summary, durationMs }`.
- **Fix loop**: for a `failed` obligation, `counterexample` maps variable names to concrete values. Write a `test(...)` that calls the function with those values (expect `t.traps("T00x", ...)` for trap obligations), then fix the code or add/tighten `requires` / `invariant`.

**`mutate`**
- `{ kind: "mutant", id, file, fn, layer, op, range, status, killedBy?, deadCode?, witness?: { args, base, mutant }, cached? }` — `status` is `killed | survived | timeout`.
- `{ kind: "baseline-failure", test, file?, message, trap? }` — the unmutated tests already fail; fix them first.
- `{ kind: "mutate-summary", total, killed, survived, timeout, unreached, score, cached, skipped?, skippedTests? }` — `--fail-on-survived` exits `1` if any mutant survives.
- MCP `triad_mutate` returns one object: `{ ok, file, diagnostics, baselineFailure?, mutants, summary, durationMs }`.
- **Fix loop**: for a `survived` mutant, `witness.args` is an input where the original (`base`) and mutated (`mutant`) results differ. Add `test(...)` asserting `t.eq(fn(...witness.args), <base>)`. `deadCode: true` means the mutated code is unreachable (remove it). If the mutant is genuinely equivalent, suppress it with a trailing `// triad-equivalent[op]: reason` comment.

### 6.3 `triad mcp` Rules
- **Tools (7)**: `triad_check`, `triad_query`, `triad_explain`, `triad_test`, `triad_mutate`, `triad_prove`, `triad_build`.
- **In-memory `content` / `overlays` are supported only by `triad_check`, `triad_query`, and `triad_prove`**. `triad_test`, `triad_mutate`, and `triad_build` require saved files on disk.
- `triad_check` has **no** `fix` option, and there is **no** `triad_run` MCP tool (use `triad_test` or CLI `triad run`).

### 6.4 Toolchain-Free / Sandbox Execution Scope

What works with only Node.js >= 24 + TypeScript 7 (no `cc` / `clang --target=wasm32` / `wasm-ld` / `z3`):
- `triad check` (without `*.c.d.ts` C FFI), `triad query`, `triad explain`.
- `triad prove` — falls back to the bundled `z3-solver` Wasm when no native `z3` / `cvc5` is on `PATH` (force with `TRIAD_SMT=wasm`; use `TRIAD_SMT=<cmd>` for a custom solver).
- `triad test` / `triad mutate` on **pure `managed`** modules (no `strict`/`rt` functions and no native `t.forAll` types) skip native builds. `strict`/`rt` code needs a C compiler (`--backend=c`) and/or `clang` + `wasm-ld` (`--backend=wasm`).
- A missing C/Wasm toolchain exits with code `2` (`{"kind":"error","code":"TOOLCHAIN_ERROR",...}` with `--json`); generated C/Wasm compile failures exit `70` (`NATIVE_COMPILE_ERROR` / `WASM_COMPILE_ERROR`).

---

## 7. Runtime Traps (`T001`–`T015`) & Non-Existent Features

| Code | Trap | Code | Trap |
| :--- | :--- | :--- | :--- |
| `T001` | Integer overflow | `T009` | Invalid bitwise shift (`< 0` or `>= bitWidth`) |
| `T002` | `Slice` / `Vec` / buffer out of bounds | `T010` | Loop `invariant` violated |
| `T003` | Invalid numeric conversion (NaN / Inf / out of range) | `T011` | Stale or foreign `Pool` `Handle<T>` |
| `T004` | `requires` precondition violated | `T012` | Stale or foreign `ArenaBuf<T>` / `ArenaMark` |
| `T005` | `ensures` postcondition violated | `T013` | Overlapping slices passed to exclusive `Mut` borrow |
| `T006` | Explicit `panic`, OOM, budget exceeded, or deadlock | `T014` | `Ring.create` capacity not a power of 2 in `1..2^31` |
| `T007` | Integer division or remainder by zero | `T015` | Null `Ptr<T>` / `ConstPtr<T>` dereference |
| `T008` | Use of moved or disposed native handle | | |

### Anti-Hallucination Checklist (Features That Do NOT Exist)
- **No `FixedArray<T, N>` or `SmallVec<T, N>`** — formally deferred in Stage 5; use `Vec`, `Slice`, `Arena`, or Copy records.
- **No wrapper `Option<T>` / `Some` / `None`** — unified on `T | undefined`.
- **No `Result.unwrap()`, `throw`, or `try/catch`** — match on `res.kind === "ok" | "err"`.
- **No C FFI on Wasm/Browser** (`*.c.d.ts`, `Ptr`, `CHandle`, `"use unsafe"` trigger `E4009`).
- **Not an adversarial JS sandbox (SES)** — compiler does not chase `Object.defineProperty` / `Reflect.apply` / reflection tricks.
