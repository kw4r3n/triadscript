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
  type Ref,
  type Slice,
} from "@kw4r3n/triad-core";
import { createNodeStd } from "@kw4r3n/triad-std/node";

type Tok = { readonly kind: u8; readonly start: u32; readonly end: u32 };
type Summ = { readonly idents: u32; readonly numbers: u32; readonly symbols: u32; readonly sum: u32 };

const N_DEFAULT: usize = usize(16000000);
const RUNS: usize = usize(7);

function lcg(x: u32): u32 {
  "use rt";
  return wrapAdd(wrapMul(x, u32(1664525)), u32(1013904223));
}

function symChar(r: u32): u8 {
  "use rt";
  // + - * / = ; ( ) { } < > !
  switch (r) {
    case u32(0):
      return u8(43);
    case u32(1):
      return u8(45);
    case u32(2):
      return u8(42);
    case u32(3):
      return u8(47);
    case u32(4):
      return u8(61);
    case u32(5):
      return u8(59);
    case u32(6):
      return u8(40);
    case u32(7):
      return u8(41);
    case u32(8):
      return u8(123);
    case u32(9):
      return u8(125);
    case u32(10):
      return u8(60);
    case u32(11):
      return u8(62);
    default:
      return u8(33);
  }
}

function genInput(alloc: Alloc, n: usize): Vec<u8> {
  "use owned";
  requires(n <= usize(4000000000));
  const v = Vec.create<u8>(alloc, n + usize(32));
  let x: u32 = u32(12345);
  while (v.length < n) {
    if (v.length > usize(0)) v.push(u8(32));
    x = lcg(x);
    const k: u32 = rem(x >>> u32(16), u32(10));
    if (k < u32(5)) {
      x = lcg(x);
      const len: u32 = u32(1) + rem(x >>> u32(16), u32(8));
      for (let q: u32 = u32(0); q < len; q += u32(1)) {
        x = lcg(x);
        if (q === u32(0)) {
          const r: u32 = rem(x >>> u32(16), u32(27));
          v.push(r < u32(26) ? u8(u32(97) + r) : u8(95));
        } else {
          const r: u32 = rem(x >>> u32(16), u32(37));
          v.push(r < u32(26) ? u8(u32(97) + r) : r < u32(36) ? u8(u32(48) + (r - u32(26))) : u8(95));
        }
      }
    } else if (k < u32(8)) {
      x = lcg(x);
      const len: u32 = u32(1) + rem(x >>> u32(16), u32(6));
      for (let q: u32 = u32(0); q < len; q += u32(1)) {
        x = lcg(x);
        v.push(u8(u32(48) + rem(x >>> u32(16), u32(10))));
      }
    } else {
      x = lcg(x);
      const r: u32 = rem(x >>> u32(16), u32(17));
      if (r < u32(13)) {
        v.push(symChar(r));
      } else {
        const t: u32 = r - u32(13);
        v.push(t === u32(0) ? u8(62) : t === u32(1) ? u8(60) : t === u32(2) ? u8(61) : u8(33));
        v.push(u8(61));
      }
    }
  }
  return v;
}

function isIdStart(c: u8): boolean {
  "use rt";
  return (c >= u8(97) && c <= u8(122)) || c === u8(95);
}

function isDigit(c: u8): boolean {
  "use rt";
  return c >= u8(48) && c <= u8(57);
}

function tokenize(alloc: Alloc, bytes: Ref<Slice<u8>>): Vec<Tok> {
  "use owned";
  const out = Vec.create<Tok>(alloc, usize(1024));
  const n: usize = bytes.length;
  let i: usize = usize(0);
  while (i < n) {
    invariant(i <= n && n === bytes.length);
    const c: u8 = bytes.get(i);
    if (c === u8(32)) {
      i += usize(1);
    } else if (isIdStart(c)) {
      let j: usize = i + usize(1);
      while (j < n && (isIdStart(bytes.get(j)) || isDigit(bytes.get(j)))) {
        invariant(i < j && j <= n && n === bytes.length);
        j += usize(1);
      }
      out.push({ kind: u8(0), start: u32(i), end: u32(j) });
      i = j;
    } else if (isDigit(c)) {
      let j: usize = i + usize(1);
      while (j < n && isDigit(bytes.get(j))) {
        invariant(i < j && j <= n && n === bytes.length);
        j += usize(1);
      }
      out.push({ kind: u8(1), start: u32(i), end: u32(j) });
      i = j;
    } else {
      let j: usize = i + usize(1);
      if (
        (c === u8(62) || c === u8(60) || c === u8(61) || c === u8(33)) &&
        j < n &&
        bytes.get(j) === u8(61)
      ) {
        j += usize(1);
      }
      out.push({ kind: u8(2), start: u32(i), end: u32(j) });
      i = j;
    }
  }
  return out;
}

function summarize(bytes: Ref<Slice<u8>>, toks: Ref<Slice<Tok>>): Summ {
  "use rt";
  let a: u32 = u32(0);
  let b: u32 = u32(0);
  let s: u32 = u32(0);
  let sum: u32 = u32(0);
  for (let k: usize = usize(0); k < toks.length; k += usize(1)) {
    const t: Tok = toks.get(k);
    if (t.kind === u8(0)) {
      a += u32(1);
    } else if (t.kind === u8(1)) {
      b += u32(1);
      let val: u32 = u32(0);
      for (let p: usize = usize(t.start); p < usize(t.end); p += usize(1)) {
        val = wrapAdd(wrapMul(val, u32(10)), u32(bytes.get(p)) - u32(48));
      }
      sum = wrapAdd(sum, val);
    } else {
      s += u32(1);
    }
  }
  return { idents: a, numbers: b, symbols: s, sum };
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
      std.log.error(`t1: ${parsed.error}`);
      return 1;
    }
    if (parsed.value > 4000000000) {
      std.log.error(`t1: n out of range (${parsed.value})`);
      return 1;
    }
    n = usize(parsed.value);
  }

  using bytes = genInput(host.alloc, n);
  const times: number[] = [];
  let checksum = 0;
  for (let r = 0; r < RUNS; r += 1) {
    const t0 = std.clock.nowMs();
    using toks = tokenize(host.alloc, bytes);
    const s = summarize(bytes, toks);
    const t1 = std.clock.nowMs();
    times.push(t1 - t0);
    let h = 2166136261;
    h = Math.imul(h ^ s.idents, 16777619) >>> 0;
    h = Math.imul(h ^ s.numbers, 16777619) >>> 0;
    h = Math.imul(h ^ s.symbols, 16777619) >>> 0;
    h = Math.imul(h ^ s.sum, 16777619) >>> 0;
    checksum = h;
  }
  const sorted = times.toSorted((a: number, b: number): number => a - b);
  const best = sorted[0] ?? 0;
  const median = sorted[3] ?? best;
  std.log.info(`task=t1 variant=triad n=${n} checksum=${checksum} best_ms=${best} median_ms=${median}`);
  return 0;
}
