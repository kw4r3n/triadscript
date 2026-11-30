import {
  Result,
  Vec,
  i32,
  i64,
  invariant,
  rem,
  requires,
  u32,
  usize,
  wrapAdd,
  wrapMul,
  type Alloc,
  type HostCaps,
  type Ref,
  type Slice,
} from "@kw4r3n/triad-core";
import { createNodeStd } from "@kw4r3n/triad-std/node";

const N_DEFAULT: usize = usize(800000);
const RUNS: usize = usize(7);

function genKeys(alloc: Alloc, n: usize): Vec<i32> {
  "use owned";
  const v = Vec.create<i32>(alloc, n);
  let x: u32 = u32(12345);
  for (let i: usize = usize(0); i < n; i += usize(1)) {
    x = wrapAdd(wrapMul(x, u32(1664525)), u32(1013904223));
    v.push(i32(x >>> u32(1)) - i32(1073741824));
  }
  return v;
}

function core(alloc: Alloc, keys: Ref<Slice<i32>>): u32 {
  "use owned";
  requires(keys.length <= usize(2147483647));
  const n: usize = keys.length;
  const left = Vec.filled<i32>(alloc, n, i32(-1));
  const right = Vec.filled<i32>(alloc, n, i32(-1));
  for (let i: usize = usize(1); i < n; i += usize(1)) {
    const k: i32 = keys.get(i);
    let cur: usize = usize(0);
    while (cur < n) {
      invariant(n === keys.length && left.length === n && right.length === n);
      if (k < keys.get(cur)) {
        const l: i32 = left.get(cur);
        if (l < i32(0)) {
          left.set(cur, i32(i));
          break;
        }
        cur = usize(l);
      } else {
        const r: i32 = right.get(cur);
        if (r < i32(0)) {
          right.set(cur, i32(i));
          break;
        }
        cur = usize(r);
      }
    }
  }
  const nodes = Vec.create<u32>(alloc, usize(64));
  const depths = Vec.create<u32>(alloc, usize(64));
  let sum: i64 = i64(0);
  let levels: u32 = u32(0);
  if (n > usize(0)) {
    nodes.push(u32(0));
    depths.push(u32(0));
  }
  while (nodes.length > usize(0)) {
    const nd = nodes.pop();
    const dp = depths.pop();
    if (nd !== undefined && dp !== undefined) {
      const node: usize = usize(nd);
      if (dp + u32(1) > levels) levels = dp + u32(1);
      if (rem(dp, u32(2)) === u32(0)) sum += i64(keys.get(node));
      const l: i32 = left.get(node);
      const r: i32 = right.get(node);
      if (l >= i32(0)) {
        nodes.push(u32(l));
        depths.push(dp + u32(1));
      }
      if (r >= i32(0)) {
        nodes.push(u32(r));
        depths.push(dp + u32(1));
      }
    }
  }
  const low: u32 = u32(sum & i64(4294967295n));
  return low ^ levels;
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
      std.log.error(`t3: ${parsed.error}`);
      return 1;
    }
    if (parsed.value > 2147483647) {
      std.log.error(`t3: n out of range (${parsed.value})`);
      return 1;
    }
    n = usize(parsed.value);
  }

  using keys = genKeys(host.alloc, n);
  const times: number[] = [];
  let checksum = 0;
  for (let r = 0; r < RUNS; r += 1) {
    const t0 = std.clock.nowMs();
    checksum = core(host.alloc, keys);
    times.push(std.clock.nowMs() - t0);
  }
  const sorted = times.toSorted((a: number, b: number): number => a - b);
  const best = sorted[0] ?? 0;
  const median = sorted[3] ?? best;
  std.log.info(`task=t3 variant=triad n=${n} checksum=${checksum} best_ms=${best} median_ms=${median}`);
  return 0;
}
