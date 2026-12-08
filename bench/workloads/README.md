# Strict/RT Non-Numeric Workloads and Allocation Micro-Benchmarks

Non-CI benchmark suite comparing TriadScript (`cDev`, `cRel`, `wasmDev`, `wasmRel` via `buildProject`) with matching-layout Rust (`*_same.rs`) and idiomatic stdlib Rust (`*_idiom.rs`) on five non-numeric workloads, plus micro-benchmarks for allocation and managed-to-strict boundary crossings (`m`).

## What is measured

- **Workloads (`t1`–`t5`)** — each builds its input outside the timer (`genInput` / `build` / `genKeys` / `setup` / `gen`), runs the strict/rt core 7 times inside the loop timed with `std.clock.nowMs()`, and reports `best_ms` (minimum of 7) and `median_ms`. Each workload also accepts an optional first CLI argument to override `N`:
  - `t1`: tokenizer over 16,000,000 bytes (default `N = 16000000`, full-scale checksum `1282472460`)
  - `t2`: word frequency over 4,000,000 words with open-addressing FNV-1a table (default `N = 4000000`, full-scale checksum `4274193343`)
  - `t3`: iterative unbalanced binary search tree over 800,000 keys (default `N = 800000`, full-scale checksum `2574783783`)
  - `t4`: counting-layout grouping of 8,000,000 pairs (default `N = 8000000`, full-scale checksum `2207450853`)
  - `t5`: stable merge + simulation over 2 x 4,000,000 events (default `N = 4000000`, full-scale checksum `3321175533`)
- **Micro-benchmarks (`m/m.ts`, `m/m.rs`)**:
  - `alloc_small`: create a 16-element `Vec<u32>` and push/read 16 values `N` times inside one strict call (`m.ts` accepts optional `[count]` and `"alloc_small"` | `"smoke"` args; defaults to `N = 1000000`)
  - `push_grow`: 20,000,000 `push` calls on one `Vec<u32>` starting at capacity 16
  - `call_scalar`: 2,000,000 managed-to-strict scalar calls (`add1(x: i32)`)
  - `call_slice_small`: 1,000,000 managed-to-strict calls with a 16-element `Ref<Slice<f32>>`
  - `call_slice_large`: 200 managed-to-strict calls with a 4,000,000-element `Ref<Slice<f32>>`

## How to run

```sh
pnpm bench:workloads
```

For fast local iteration (1 run, smaller `N`, and `"smoke"` counts on `m`):

```sh
node bench/workloads/run.ts --quick
```

- Requires a C compiler and `clang`/`lld` (for Wasm). If `rustc` is installed, `rust-same` and `rust-idiom` columns and ratios are included in full runs; otherwise `rustc` columns are omitted with a one-line notice. Under `--quick`, the `rust-same`, `rust-idiom`, and `Rust` columns are omitted, and Rust is skipped for `t1`, `t3`, `t4`, `t5`, and `m` (only `t2` runs Rust for checksum verification).
- Builds and measures four TriadScript variants (`cDev`, `cRel`, `wasmDev`, `wasmRel`) and records `provedEliminated` for `--release` builds.
- Each workload variant (`t1`–`t5`) runs 3 times (1 time under `--quick`) and reports the minimum `best_ms`. If any variant produces a mismatched checksum, the script exits with code `1`.
- This benchmark is **not** run in CI.

## Baseline

Measured on `master` at commit `0536c03` (`2026-12-08`) via `pnpm bench:workloads` (exit code `0`, all checksums matched).

- **OS / Arch**: `Linux 7.3.7-2-cachyos x86_64`
- **CPU**: `AMD Ryzen 9 5900X 12-Core Processor` (24 logical CPUs)
- **Node.js**: `v26.14.0`
- **Rust**: `rustc 1.99.1 (58cf8f9c3 2026-10-13)` (`-C opt-level=3`)
- **C / Wasm compilers**: `cc (GCC) 16.2.1 20261122` (`-O2`), `clang version 23.1.5` (`-O2` dev / `-O3 --strip-all` `--release`)

### Workloads (min `best_ms` over 3 runs)

| Task | checksum | triad C dev | triad C release | triad Wasm dev | triad Wasm release | provedEliminated | rust-same | rust-idiom |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| t1 tokenizer (16,000,000 B) | 1282472460 | 73.0 ms (1.12x) | 74.0 ms (1.13x) | 76.0 ms (1.17x) | 74.0 ms (1.13x) | 47 | 65.2 ms | 75.7 ms (1.16x) |
| t2 word frequency (4,000,000 words) | 4274193343 | 79.0 ms (1.27x) | 64.0 ms (1.03x) | 77.0 ms (1.24x) | 72.0 ms (1.16x) | 47 | 62.2 ms | 154.3 ms (2.48x) |
| t3 binary search tree (800,000 keys) | 2574783783 | 167.0 ms (0.99x) | 154.0 ms (0.92x) | 160.0 ms (0.95x) | 161.0 ms (0.96x) | 24 | 168.1 ms | 268.9 ms (1.60x) |
| t4 grouping (8,000,000 pairs) | 2207450853 | 30.0 ms (1.08x) | 32.0 ms (1.15x) | 35.0 ms (1.26x) | 35.0 ms (1.26x) | 45 | 27.8 ms | 76.0 ms (2.73x) |
| t5 event merge (2 x 4,000,000 events) | 3321175533 | 57.0 ms (0.91x) | 60.0 ms (0.95x) | 74.0 ms (1.18x) | 74.0 ms (1.18x) | 28 | 63.0 ms | 68.2 ms (1.08x) |

### Allocation and boundary (`m`; `provedEliminated=10`)

| Measurement | n | triad C dev | triad C release | triad Wasm dev | triad Wasm release | Rust |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| alloc_small | 1000000 | 13.00 ns (13 ms) | 12.00 ns (12 ms) | 68.00 ns (68 ms) | 45.00 ns (45 ms) | 7.54 ns (7.535 ms) |
| push_grow | 20000000 | 0.75 ns (15 ms) | 0.75 ns (15 ms) | 2.25 ns (45 ms) | 1.95 ns (39 ms) | 0.86 ns (17.243 ms) |
| call_scalar | 2000000 | 23.00 ns (46 ms) | 24.00 ns (48 ms) | 17.00 ns (34 ms) | 16.00 ns (32 ms) | n/a |
| call_slice_small | 1000000 | 130.0 ns (130 ms) | 130.0 ns (130 ms) | 39.00 ns (39 ms) | 38.00 ns (38 ms) | 2.50 ns (2.498 ms) |
| call_slice_large | 200 | 0.00 ns (0 ms) | 0.00 ns (0 ms) | 0.00 ns (0 ms) | 0.00 ns (0 ms) | 2.96 ns (0.001 ms) |

### Wasm `alloc_small` scaling

| Count (N) | Wasm dev total_ms | Wasm dev per_op_ns | vs first | Wasm rel total_ms | Wasm rel per_op_ns | chk |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 10000 | 1 | 100.0 ns | 1.00x | 1 | 100.0 ns | 801120000 |
| 20000 | 2 | 100.0 ns | 2.00x | 2 | 100.0 ns | 3202240000 |
| 40000 | 3 | 75.00 ns | 3.00x | 3 | 75.00 ns | 4214545408 |
| 1000000 | 68 | 68.00 ns | 68.00x | 45 | 45.00 ns | 2882894848 |

### Optimization deltas (`76a28b4` -> `27fb76e` -> `0536c03`) and Gate 2 closure summary

- **Post-Stage-5 optimizations (`27fb76e` -> `0536c03`, including `cda832a..d486b17` and `be0e86c`)**: Wasm allocator `triad_heap_virgin` `calloc` skip, in-place `realloc`, word memory ops, `--strip-all`, and N-API/Wasm bridge fast paths cut C `--release` `alloc_small` from `17.00 ns` to `12.00 ns`, `push_grow` from `0.85 ns` to `0.75 ns`, `call_scalar` from `56.50 ns` to `24.00 ns`, `call_slice_small` from `192.0 ns` to `130.0 ns`, and Wasm `--release` `alloc_small` from `56.00 ns` to `45.00 ns`, `push_grow` from `3.75 ns` to `1.95 ns`, `call_scalar` from `123.5 ns` to `16.00 ns` (`7.7x`), and `call_slice_small` from `279.0 ns` to `38.00 ns` (`7.3x`), bringing C `--release` to `0.92x–1.15x` of `rust-same` (beating `rust-idiom` on `t1`–`t5`) and Wasm `--release` to `0.96x–1.26x` of `rust-same`.
- **Stage 5 codegen optimizations (`1a97beb` / `27fb76e`)**: Inlining hot `Slice.{get,set}` and `Vec.{push,tryPush,pop}` helpers (with `TRIAD_NOINLINE` on `Vec._reserve` + `TRIAD_UNLIKELY` branch hints), inlining private small leaf functions without call-depth/stack probes, and compiling Wasm `--release` at `-O3` (while keeping C `--release` at `-O2` to avoid GCC `-O3`'s `t4` regression) cut C `--release` `t1` from `104.0 ms` to `75.0 ms` (`-27.9%`), C `--release` `t5` from `79.0 ms` to `68.0 ms` (`-13.9%`), C `--release` `push_grow` to `0.85 ns` (matching Rust `0.85 ns`), Wasm `--release` `alloc_small` from `130.0 ns` to **`56.00 ns`** (`-56.9%`, ~30x faster than `szigyr` Stage 1's `1,661 ns`), and Wasm `--release` `push_grow` from `6.80 ns` to `3.75 ns` (`-44.9%`).
- **Stage 5 Gate 2 (`FixedArray<T, N>` / `SmallVec<T, N>`) — formally deferred (historical Stage 5 decision at `27fb76e`)**: With C `--release` at `0.92x`–`1.43x` of `rust-same`, Wasm `--release` at `1.00x`–`1.24x` of `rust-same` (both beating `rust-idiom` on `t1`/`t2`/`t3`/`t4`), and Wasm `alloc_small` down to `56.00 ns` (`70.00 ns` dev) scaling linearly, existing `Vec`/`Slice`/`Arena` cover all workloads and sample apps cleanly without adding stack fixed-capacity complexity to the type checker, IR, and both backends. See [docs/STAGE5-DESIGN.md §10](../../docs/STAGE5-DESIGN.md#10-stage-5c-2-詳細設計確定-5c2-d1d5).
