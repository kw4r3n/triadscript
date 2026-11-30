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

- Requires a C compiler and `clang`/`lld` (for Wasm). If `rustc` is installed, `rust-same` and `rust-idiom` columns and ratios are included; otherwise `rustc` columns are omitted with a one-line notice.
- Builds and measures four TriadScript variants (`cDev`, `cRel`, `wasmDev`, `wasmRel`) and records `provedEliminated` for `--release` builds.
- Each workload variant (`t1`–`t5`) runs 3 times (1 time under `--quick`) and reports the minimum `best_ms`. If any variant produces a mismatched checksum, the script exits with code `1`.
- This benchmark is **not** run in CI.

## Baseline

Measured on `master` at commit `76a28b4` (`2026-11-30`) via `pnpm bench:workloads` (exit code `0`, all checksums matched):

- **OS / Arch**: `Linux 7.3.6-3-cachyos x86_64`
- **CPU**: `AMD Ryzen 9 5900X 12-Core Processor` (24 logical CPUs)
- **Node.js**: `v26.13.1`
- **Rust**: `rustc 1.99.1 (58cf8f9c3 2026-10-13)` (`-C opt-level=3`)
- **C / Wasm compilers**: `cc (GCC) 16.2.1 20261122`, `clang version 23.1.5`

### Workloads (min `best_ms` over 3 runs)

| Task | checksum | triad C dev | triad C release | triad Wasm dev | triad Wasm release | provedEliminated | rust-same | rust-idiom |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| t1 tokenizer (16,000,000 B) | 1282472460 | 109.0 ms (1.64x) | 104.0 ms (1.56x) | 85.0 ms (1.28x) | 77.0 ms (1.16x) | 148 | 66.5 ms | 76.6 ms (1.15x) |
| t2 word frequency (4,000,000 words) | 4274193343 | 93.0 ms (1.46x) | 72.0 ms (1.13x) | 78.0 ms (1.23x) | 77.0 ms (1.21x) | 105 | 63.6 ms | 150.2 ms (2.36x) |
| t3 binary search tree (800,000 keys) | 2574783783 | 171.0 ms (1.02x) | 169.0 ms (1.01x) | 170.0 ms (1.01x) | 175.0 ms (1.04x) | 54 | 167.6 ms | 238.5 ms (1.42x) |
| t4 grouping (8,000,000 pairs) | 2207450853 | 39.0 ms (1.39x) | 40.0 ms (1.43x) | 35.0 ms (1.25x) | 34.0 ms (1.21x) | 93 | 28.0 ms | 79.2 ms (2.83x) |
| t5 event merge (2 x 4,000,000 events) | 3321175533 | 82.0 ms (1.25x) | 79.0 ms (1.21x) | 81.0 ms (1.24x) | 75.0 ms (1.15x) | 61 | 65.5 ms | 70.4 ms (1.07x) |

### Allocation and boundary (`m`; `provedEliminated=31`)

| Measurement | n | triad C dev | triad C release | triad Wasm dev | triad Wasm release | Rust |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| alloc_small | 1000000 | 37.00 ns (37 ms) | 23.00 ns (23 ms) | 95.00 ns (95 ms) | 130.0 ns (130 ms) | 7.55 ns (7.555 ms) |
| push_grow | 20000000 | 1.95 ns (39 ms) | 1.10 ns (22 ms) | 5.05 ns (101 ms) | 6.80 ns (136 ms) | 0.86 ns (17.199 ms) |
| call_scalar | 2000000 | 60.00 ns (120 ms) | 62.00 ns (124 ms) | 140.5 ns (281 ms) | 124.0 ns (248 ms) | n/a |
| call_slice_small | 1000000 | 188.0 ns (188 ms) | 186.0 ns (186 ms) | 277.0 ns (277 ms) | 288.0 ns (288 ms) | 2.65 ns (2.652 ms) |
| call_slice_large | 200 | 5000.0 ns (1 ms) | 0.00 ns (0 ms) | 0.00 ns (0 ms) | 0.00 ns (0 ms) | 3.91 ns (0.001 ms) |

### Wasm `alloc_small` scaling

| Count (N) | Wasm dev total_ms | Wasm dev per_op_ns | vs first | Wasm rel total_ms | Wasm rel per_op_ns | chk |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 10000 | 2 | 200.0 ns | 1.00x | 2 | 200.0 ns | 801120000 |
| 20000 | 4 | 200.0 ns | 2.00x | 4 | 200.0 ns | 3202240000 |
| 40000 | 5 | 125.0 ns | 2.50x | 7 | 175.0 ns | 4214545408 |
| 1000000 | 95 | 95.00 ns | 47.50x | 130 | 130.0 ns | 2882894848 |

### Gate 2 `alloc_small` and macro comparison summary

- **Wasm `alloc_small`**: `95.00 ns` (`95 ms`) in Wasm dev and `130.0 ns` (`130 ms`) in Wasm `--release` at `N = 1,000,000`, down from `1,661 ns` in `szigyr` Stage 1, and scaling linearly from `2 ms` at `N = 10,000` to `95 ms` (`47.50x`) in dev / `130 ms` in `--release`.
- **C `alloc_small` vs Rust**: `37.00 ns` (`37 ms`) in C dev and `23.00 ns` (`23 ms`) in C `--release` (compared with `51 ns` in `szigyr` Stage 1), versus `7.55 ns` (`7.555 ms`) in Rust (`Vec::with_capacity(16)`).
- **Context for Gate 2 (`FixedArray` / `SmallVec`)**: Across `t1`–`t5`, Triad C `--release` runs at `1.01x`–`1.56x` of `rust-same` and Triad Wasm `--release` at `1.04x`–`1.21x` (with `54`–`148` bounds/trap checks proved eliminated), while outperforming `rust-idiom` on `t2`, `t3`, and `t4`. On `m`, per-allocation `alloc_small` still has a ~3.0x gap on C `--release` (`23.00 ns` vs `7.55 ns`) and ~12.6x–17.2x on Wasm (`95.00 ns`–`130.0 ns` vs `7.55 ns`), and `managed`-to-`strict`/`rt` boundary crossings (`call_scalar` `62.00 ns` C / `124.0 ns` Wasm, `call_slice_small` `186.0 ns` C / `288.0 ns` Wasm) dominate tiny kernel calls (`call_slice_large` `n = 200` completes within 1 ms timer resolution: `0 ms`–`1 ms`). See [docs/STAGE5-DESIGN.md §10](../../docs/STAGE5-DESIGN.md#10-stage-5c-2-詳細設計確定-5c2-d1d5) for Gate 2 evaluation.
