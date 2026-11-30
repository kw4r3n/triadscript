import {
  Result,
  Vec,
  f32,
  f64,
  i32,
  rem,
  requires,
  u32,
  usize,
  wrapAdd,
  type Alloc,
  type HostCaps,
  type Ref,
  type Slice,
} from "@kw4r3n/triad-core";
import type { Log } from "@kw4r3n/triad-std";
import { createNodeStd } from "@kw4r3n/triad-std/node";

function allocSmall(alloc: Alloc, n: u32): u32 {
  "use owned";
  let sum: u32 = u32(0);
  for (let i: u32 = u32(0); i < n; i += u32(1)) {
    const v = Vec.create<u32>(alloc, usize(16));
    for (let j: u32 = u32(0); j < u32(16); j += u32(1)) {
      v.push(wrapAdd(i, j));
    }
    for (let j: usize = usize(0); j < v.length; j += usize(1)) {
      sum = wrapAdd(sum, v.get(j));
    }
  }
  return sum;
}

function pushGrow(alloc: Alloc, n: u32): u32 {
  "use owned";
  const v = Vec.create<u32>(alloc, usize(16));
  for (let i: u32 = u32(0); i < n; i += u32(1)) {
    v.push(i);
  }
  if (v.length === usize(0)) return u32(0);
  return wrapAdd(v.get(v.length - usize(1)), u32(v.length));
}

function add1(x: i32): i32 {
  "use rt";
  return wrapAdd(x, i32(1));
}

function first(s: Ref<Slice<f32>>): f32 {
  "use rt";
  requires(s.length >= usize(1));
  return s.get(usize(0));
}

function mk(alloc: Alloc, n: usize): Vec<f32> {
  "use owned";
  const v = Vec.create<f32>(alloc, n);
  for (let i: usize = usize(0); i < n; i += usize(1)) {
    v.push(f32(rem(u32(i), u32(7))));
  }
  return v;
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

function reportLine(log: Log, name: string, n: number, ms: number, chk: number): void {
  const perOpNs = n > 0 ? (ms * 1000000) / n : 0;
  log.info(`micro=${name} n=${n} total_ms=${ms} per_op_ns=${perOpNs} chk=${chk}`);
}

export function main(host: HostCaps): number {
  const std = createNodeStd(host);
  const args = std.proc.args();
  let allocN = 1000000;
  const arg0 = args[0];
  if (arg0 !== undefined) {
    const parsed = parseU32Arg(arg0);
    if (parsed.kind === "err") {
      std.log.error(`invalid alloc_small count '${arg0}': ${parsed.error}`);
      return 1;
    }
    allocN = parsed.value;
  }

  const mode = args[1];
  let t0 = std.clock.nowMs();
  const r1 = allocSmall(host.alloc, u32(allocN));
  reportLine(std.log, "alloc_small", allocN, std.clock.nowMs() - t0, f64(r1));
  if (mode === "alloc_small") return 0;

  const isSmoke = mode === "smoke";
  const pushCount = isSmoke ? 2000 : 20000000;
  const scalarCount = isSmoke ? 2000 : 2000000;
  const sliceSmallCount = isSmoke ? 2000 : 1000000;
  const sliceLargeLen = isSmoke ? 16 : 4000000;
  const sliceLargeCount = isSmoke ? 16 : 200;

  t0 = std.clock.nowMs();
  const r2 = pushGrow(host.alloc, u32(pushCount));
  reportLine(std.log, "push_grow", pushCount, std.clock.nowMs() - t0, f64(r2));

  let acc = 0;
  t0 = std.clock.nowMs();
  for (let i = 0; i < scalarCount; i += 1) {
    acc = add1(i32(acc));
  }
  reportLine(std.log, "call_scalar", scalarCount, std.clock.nowMs() - t0, f64(acc));

  using small = mk(host.alloc, usize(16));
  let f = 0;
  t0 = std.clock.nowMs();
  for (let i = 0; i < sliceSmallCount; i += 1) {
    f += f64(first(small));
  }
  reportLine(std.log, "call_slice_small", sliceSmallCount, std.clock.nowMs() - t0, f);

  using big = mk(host.alloc, usize(sliceLargeLen));
  f = 0;
  t0 = std.clock.nowMs();
  for (let i = 0; i < sliceLargeCount; i += 1) {
    f += f64(first(big));
  }
  reportLine(std.log, "call_slice_large", sliceLargeCount, std.clock.nowMs() - t0, f);

  return 0;
}
