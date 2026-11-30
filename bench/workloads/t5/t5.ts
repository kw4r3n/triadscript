import {
  Result,
  Vec,
  i32,
  i64,
  invariant,
  rem,
  requires,
  u32,
  u8,
  usize,
  wrapAdd,
  wrapMul,
  type Alloc,
  type HostCaps,
  type Ref,
  type Slice,
} from "@kw4r3n/triad-core";
import { createNodeStd } from "@kw4r3n/triad-std/node";

type Ev = { readonly time: u32; readonly kind: u8; readonly value: i32 };

const N_DEFAULT: usize = usize(4000000);
const RUNS: usize = usize(7);

function lcg(x: u32): u32 {
  "use rt";
  return wrapAdd(wrapMul(x, u32(1664525)), u32(1013904223));
}

function skip(seed: u32, steps: usize): u32 {
  "use rt";
  let x: u32 = seed;
  for (let i: usize = usize(0); i < steps; i += usize(1)) {
    x = lcg(x);
  }
  return x;
}

function gen(alloc: Alloc, n: usize, seed: u32): Vec<Ev> {
  "use owned";
  const v = Vec.create<Ev>(alloc, n);
  let x: u32 = seed;
  let t: u32 = u32(0);
  for (let i: usize = usize(0); i < n; i += usize(1)) {
    x = lcg(x);
    t += x >>> u32(30);
    x = lcg(x);
    const kind: u8 = u8(rem(x >>> u32(24), u32(3)));
    x = lcg(x);
    const value: i32 = i32(x >>> u32(16)) - i32(32768);
    v.push({ time: t, kind, value });
  }
  return v;
}

function merge(alloc: Alloc, a: Ref<Slice<Ev>>, b: Ref<Slice<Ev>>): Vec<Ev> {
  "use owned";
  requires(a.length <= usize(1000000000) && b.length <= usize(1000000000));
  const out = Vec.create<Ev>(alloc, a.length + b.length);
  let i: usize = usize(0);
  let j: usize = usize(0);
  while (i < a.length && j < b.length) {
    invariant(i <= a.length && j <= b.length);
    if (b.get(j).time < a.get(i).time) {
      out.push(b.get(j));
      j += usize(1);
    } else {
      out.push(a.get(i));
      i += usize(1);
    }
  }
  while (i < a.length) {
    invariant(i <= a.length);
    out.push(a.get(i));
    i += usize(1);
  }
  while (j < b.length) {
    invariant(j <= b.length);
    out.push(b.get(j));
    j += usize(1);
  }
  return out;
}

function simulate(m: Ref<Slice<Ev>>): u32 {
  "use rt";
  let active: u32 = u32(0);
  let maxActive: u32 = u32(0);
  let cc: i64 = i64(0);
  for (let i: usize = usize(0); i < m.length; i += usize(1)) {
    const e: Ev = m.get(i);
    if (e.kind === u8(0)) {
      active += u32(1);
      if (active > maxActive) maxActive = active;
    } else if (e.kind === u8(1)) {
      if (active > u32(0)) active -= u32(1);
    } else {
      cc += i64(e.value);
    }
  }
  let h: u32 = u32(17);
  h = wrapAdd(wrapMul(h, u32(31)), u32(m.length));
  h = wrapAdd(wrapMul(h, u32(31)), maxActive);
  h = wrapAdd(wrapMul(h, u32(31)), u32(cc & i64(4294967295n)));
  return h;
}

function runCore(alloc: Alloc, a: Ref<Slice<Ev>>, b: Ref<Slice<Ev>>): u32 {
  "use owned";
  requires(a.length <= usize(1000000000) && b.length <= usize(1000000000));
  const m = merge(alloc, a, b);
  return simulate(m);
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
      std.log.error(`t5: ${parsed.error}`);
      return 1;
    }
    if (parsed.value > 1000000000) {
      std.log.error(`t5: n out of range (${parsed.value})`);
      return 1;
    }
    n = usize(parsed.value);
  }

  using a = gen(host.alloc, n, u32(12345));
  using b = gen(host.alloc, n, skip(u32(12345), usize(n * 3)));
  const times: number[] = [];
  let sum = 0;
  for (let r = 0; r < RUNS; r += 1) {
    const t0 = std.clock.nowMs();
    sum = runCore(host.alloc, a, b);
    times.push(std.clock.nowMs() - t0);
  }
  const sorted = times.toSorted((x: number, y: number): number => x - y);
  const best = sorted[0] ?? 0;
  const med = sorted[3] ?? best;
  std.log.info(`task=t5 variant=triad n=${n} checksum=${sum} best_ms=${best} median_ms=${med}`);
  return 0;
}
