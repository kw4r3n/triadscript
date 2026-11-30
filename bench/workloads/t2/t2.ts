import {
  Result,
  Vec,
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
  type Mut,
  type Ref,
  type Slice,
} from "@kw4r3n/triad-core";
import { createNodeStd } from "@kw4r3n/triad-std/node";

// t2 word frequency: strict-layer FNV-1a open-addressing table. Optional first program arg overrides the word count.
const CAP: usize = usize(524288);
const MASK: u32 = u32(524287);
const VOCAB: u32 = u32(200000);
const N_DEFAULT: usize = usize(4000000);
const RUNS: usize = usize(7);

function lcg(x: u32): u32 {
  "use rt";
  return wrapAdd(wrapMul(x, u32(1664525)), u32(1013904223));
}

function build(alloc: Alloc, n: usize): Vec<u8> {
  "use owned";
  requires(n <= usize(400000000));
  const buf = Vec.create<u8>(alloc, n * usize(9));
  let x: u32 = u32(12345);
  for (let i: usize = usize(0); i < n; i += usize(1)) {
    x = lcg(x);
    let id: u32 = rem(x >>> u32(14), VOCAB);
    x = lcg(x);
    const b: u32 = rem(x >>> u32(14), VOCAB);
    if (b < id) id = b;
    x = lcg(x);
    const c: u32 = rem(x >>> u32(14), VOCAB);
    if (c < id) id = c;
    let s: u32 = wrapAdd(wrapMul(id, u32(2654435761)), u32(12345));
    s = lcg(s);
    const len: u32 = u32(1) + (s >>> u32(29));
    if (i > usize(0)) buf.push(u8(32));
    for (let k: u32 = u32(0); k < len; k += u32(1)) {
      s = lcg(s);
      buf.push(u8(u32(97) + rem(s >>> u32(16), u32(26))));
    }
  }
  return buf;
}

function countWords(
  buf: Ref<Slice<u8>>,
  off: Mut<Slice<u32>>,
  len: Mut<Slice<u32>>,
  cnt: Mut<Slice<u32>>,
  out: Mut<Slice<u32>>,
): void {
  "use rt";
  requires(
    off.length === CAP &&
      len.length === CAP &&
      cnt.length === CAP &&
      out.length === usize(7),
  );
  off.fill(u32(0));
  len.fill(u32(0));
  cnt.fill(u32(0));
  let distinct: u32 = u32(0);
  const n: usize = buf.length;
  let i: usize = usize(0);
  while (i < n) {
    invariant(i <= n && n === buf.length);
    const start: usize = i;
    let h: u32 = u32(2166136261);
    while (i < n && buf.get(i) !== u8(32)) {
      invariant(start <= i && i <= n && n === buf.length);
      h = wrapMul(h ^ u32(buf.get(i)), u32(16777619));
      i += usize(1);
    }
    const l: u32 = u32(i - start);
    const ll: usize = usize(l);
    let idx: u32 = h & MASK;
    let done = false;
    while (!done) {
      invariant(idx <= MASK && start <= i && i <= n && start + ll === i && n === buf.length);
      const slot: usize = usize(idx);
      const c: u32 = cnt.get(slot);
      if (c === u32(0)) {
        off.set(slot, u32(start));
        len.set(slot, l);
        cnt.set(slot, u32(1));
        distinct += u32(1);
        done = true;
      } else if (len.get(slot) === l) {
        const o: usize = usize(off.get(slot));
        let k: usize = usize(0);
        while (k < ll && buf.get(o + k) === buf.get(start + k)) {
          invariant(k <= ll && start + ll <= n && n === buf.length);
          k += usize(1);
        }
        if (k === ll) {
          cnt.set(slot, c + u32(1));
          done = true;
        }
      }
      if (!done) idx = (idx + u32(1)) & MASK;
    }
    if (i < n) {
      i += usize(1);
    }
  }
  let c1: u32 = u32(0);
  let o1: u32 = u32(0);
  let c2: u32 = u32(0);
  let o2: u32 = u32(0);
  let c3: u32 = u32(0);
  let o3: u32 = u32(0);
  for (let s: usize = usize(0); s < CAP; s += usize(1)) {
    const c: u32 = cnt.get(s);
    if (c === u32(0)) continue;
    const o: u32 = off.get(s);
    if (c > c1 || (c === c1 && o < o1)) {
      c3 = c2;
      o3 = o2;
      c2 = c1;
      o2 = o1;
      c1 = c;
      o1 = o;
    } else if (c > c2 || (c === c2 && o < o2)) {
      c3 = c2;
      o3 = o2;
      c2 = c;
      o2 = o;
    } else if (c > c3 || (c === c3 && o < o3)) {
      c3 = c;
      o3 = o;
    }
  }
  out.set(usize(0), distinct);
  out.set(usize(1), c1);
  out.set(usize(2), o1);
  out.set(usize(3), c2);
  out.set(usize(4), o2);
  out.set(usize(5), c3);
  out.set(usize(6), o3);
}

function fold(out: Ref<Slice<u32>>): u32 {
  "use rt";
  let h: u32 = u32(0);
  for (let i: usize = usize(0); i < out.length; i += usize(1)) {
    h = wrapAdd(wrapMul(h, u32(16777619)), out.get(i));
  }
  return h;
}

function allocU32Vec(alloc: Alloc, count: usize, val: u32): Vec<u32> {
  "use owned";
  return Vec.filled<u32>(alloc, count, val);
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
      std.log.error(`t2: ${parsed.error}`);
      return 1;
    }
    if (parsed.value > 400000000) {
      std.log.error(`t2: n out of range (${parsed.value})`);
      return 1;
    }
    n = usize(parsed.value);
  }

  using buf = build(host.alloc, n);
  using off = allocU32Vec(host.alloc, CAP, u32(0));
  using len = allocU32Vec(host.alloc, CAP, u32(0));
  using cnt = allocU32Vec(host.alloc, CAP, u32(0));
  using out = allocU32Vec(host.alloc, usize(7), u32(0));
  const times: number[] = [];
  for (let r = 0; r < RUNS; r += 1) {
    const t0 = std.clock.nowMs();
    countWords(buf, off, len, cnt, out);
    times.push(std.clock.nowMs() - t0);
  }
  const sum: u32 = fold(out);
  const sorted = times.toSorted((a: number, b: number): number => a - b);
  const best = sorted[0] ?? 0;
  const median = sorted[3] ?? best;
  std.log.info(`task=t2 variant=triad n=${n} checksum=${sum} best_ms=${best} median_ms=${median}`);
  return 0;
}
