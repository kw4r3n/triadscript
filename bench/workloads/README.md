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

_Pending: baseline numbers and ratios to be populated by `bench-runner` in Wave 2._
