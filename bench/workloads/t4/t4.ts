import {
  Result,
  Vec,
  i32,
  i64,
  rem,
  requires,
  u32,
  usize,
  wrapAdd,
  wrapMul,
  type Alloc,
  type HostCaps,
  type Mut,
  type Ref,
  type Slice,
} from "@kw4r3n/triad-core";
import { createNodeStd } from "@kw4r3n/triad-std/node";

// t4 grouping: counting layout (count per key, prefix offsets, one flat array).
const N_DEFAULT: usize = usize(8000000);
const K: usize = usize(65536);
const RUNS: usize = usize(7);

function gen(alloc: Alloc, n: usize): Vec<u32> {
  "use owned";
  requires(n <= usize(1000000000));
  // interleaved: key, value-as-u32 per pair
  const v = Vec.create<u32>(alloc, n * usize(2));
  let x: u32 = u32(12345);
  for (let i: usize = usize(0); i < n; i += usize(1)) {
    x = wrapAdd(wrapMul(x, u32(1664525)), u32(1013904223));
    const a: u32 = x >>> u32(16);
    x = wrapAdd(wrapMul(x, u32(1664525)), u32(1013904223));
    const b: u32 = x >>> u32(16);
    x = wrapAdd(wrapMul(x, u32(1664525)), u32(1013904223));
    const c: u32 = rem(x >>> u32(8), u32(2000001));
    v.push((a * b) >>> u32(16));
    v.push(c);
  }
  return v;
}

function split(
  pairs: Ref<Slice<u32>>,
  keys: Mut<Slice<u32>>,
  vals: Mut<Slice<i32>>,
): void {
  "use rt";
  requires(
    keys.length <= usize(1000000000) &&
      keys.length === vals.length &&
      pairs.length >= keys.length * usize(2),
  );
  for (let i: usize = usize(0); i < keys.length; i += usize(1)) {
    keys.set(i, pairs.get(i * usize(2)));
    vals.set(i, i32(pairs.get(i * usize(2) + usize(1))) - i32(1000000));
  }
}

function group(
  keys: Ref<Slice<u32>>,
  vals: Ref<Slice<i32>>,
  offs: Mut<Slice<u32>>,
  cur: Mut<Slice<u32>>,
  flat: Mut<Slice<i32>>,
): void {
  "use rt";
  requires(keys.length === vals.length && keys.length === flat.length);
  requires(offs.length === usize(65537) && cur.length === K);
  offs.fill(u32(0));
  for (let i: usize = usize(0); i < keys.length; i += usize(1)) {
    const k: usize = usize(keys.get(i)) + usize(1);
    offs.set(k, offs.get(k) + u32(1));
  }
  for (let k: usize = usize(1); k < offs.length; k += usize(1)) {
    offs.set(k, offs.get(k) + offs.get(k - usize(1)));
  }
  for (let k: usize = usize(0); k < cur.length; k += usize(1)) {
    cur.set(k, offs.get(k));
  }
  for (let i: usize = usize(0); i < keys.length; i += usize(1)) {
    const k: usize = usize(keys.get(i));
    const p: u32 = cur.get(k);
    flat.set(usize(p), vals.get(i));
    cur.set(k, p + u32(1));
  }
}

function report(offs: Ref<Slice<u32>>, flat: Ref<Slice<i32>>): u32 {
  "use rt";
  requires(offs.length === usize(65537));
  let h: u32 = u32(0);
  for (let k: usize = usize(0); k < K; k += usize(1)) {
    const lo: usize = usize(offs.get(k));
    const hi: usize = usize(offs.get(k + usize(1)));
    if (hi > lo) {
      let s: i64 = i64(0);
      for (let j: usize = lo; j < hi; j += usize(1)) {
        s += i64(flat.get(j));
      }
      h = wrapAdd(wrapMul(h, u32(31)), u32(k));
      h = wrapAdd(wrapMul(h, u32(31)), u32(s & i64(0xffffffffn)));
      h = wrapAdd(wrapMul(h, u32(31)), u32(hi - lo));
    }
  }
  return h;
}

function core(alloc: Alloc, keys: Ref<Slice<u32>>, vals: Ref<Slice<i32>>): u32 {
  "use owned";
  requires(keys.length === vals.length);
  const offs = Vec.filled<u32>(alloc, usize(65537), u32(0));
  const cur = Vec.filled<u32>(alloc, K, u32(0));
  const flat = Vec.filled<i32>(alloc, keys.length, i32(0));
  group(keys, vals, offs, cur, flat);
  return report(offs, flat);
}

function setup(alloc: Alloc, keys: Mut<Slice<u32>>, vals: Mut<Slice<i32>>): void {
  "use owned";
  requires(keys.length <= usize(1000000000) && keys.length === vals.length);
  const pairs = gen(alloc, keys.length);
  split(pairs, keys, vals);
}

function allocU32Vec(alloc: Alloc, count: usize, val: u32): Vec<u32> {
  "use owned";
  return Vec.filled<u32>(alloc, count, val);
}

function allocI32Vec(alloc: Alloc, count: usize, val: i32): Vec<i32> {
  "use owned";
  return Vec.filled<i32>(alloc, count, val);
}

function parseU32Arg(raw: string): Result<u32, string> {
  if (raw.length === 0 || !/^[0-9]+$/.test(raw)) {
    return Result.err(`invalid u32 '${raw}'`);
  }
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0 || n > 4294967295) {
    return Result.err(`u32 out of range '${raw}'`);
  }
  return Result.ok(u32(n));
}

export function main(host: HostCaps): number {
  const std = createNodeStd(host);
  let n: usize = N_DEFAULT;
  const arg0 = host.args[0];
  if (arg0 !== undefined) {
    const parsed = parseU32Arg(arg0);
    if (parsed.kind === "err") {
      std.log.error(`t4: ${parsed.error}`);
      return 1;
    }
    if (parsed.value > 1000000000) {
      std.log.error(`t4: n out of range (${parsed.value})`);
      return 1;
    }
    n = usize(parsed.value);
  }

  using keys = allocU32Vec(host.alloc, n, u32(0));
  using vals = allocI32Vec(host.alloc, n, i32(0));
  setup(host.alloc, keys, vals);
  const times: number[] = [];
  let cs = 0;
  for (let r = 0; r < RUNS; r += 1) {
    const t0 = std.clock.nowMs();
    cs = core(host.alloc, keys, vals);
    times.push(std.clock.nowMs() - t0);
  }
  const sorted = times.toSorted((a: number, b: number): number => a - b);
  const best = sorted[0] ?? 0;
  const median = sorted[3] ?? best;
  std.log.info(`task=t4 variant=triad n=${n} checksum=${cs} best_ms=${best} median_ms=${median}`);
  return 0;
}
