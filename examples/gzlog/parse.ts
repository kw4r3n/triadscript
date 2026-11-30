import {
  ensures,
  invariant,
  requires,
  u8,
  usize,
  type Ref,
  type Slice,
} from "@kw4r3n/triad-core";

export type LogStats = {
  readonly totalBytes: usize;
  readonly lines: usize;
  readonly errorCount: usize;
  readonly warnCount: usize;
  readonly infoCount: usize;
  readonly otherCount: usize;
};

const BYTE_LF: u8 = 10; // '\n'
const BYTE_CR: u8 = 13; // '\r'

function match4At(buf: Ref<Slice<u8>>, pos: usize, b0: u8, b1: u8, b2: u8, b3: u8): boolean {
  "use rt";
  requires(pos <= buf.length);
  if (buf.length - pos < usize(4)) {
    return false;
  }
  return (
    buf.get(pos) === b0 &&
    buf.get(pos + usize(1)) === b1 &&
    buf.get(pos + usize(2)) === b2 &&
    buf.get(pos + usize(3)) === b3
  );
}

function match5At(
  buf: Ref<Slice<u8>>,
  pos: usize,
  b0: u8,
  b1: u8,
  b2: u8,
  b3: u8,
  b4: u8,
): boolean {
  "use rt";
  requires(pos <= buf.length);
  if (buf.length - pos < usize(5)) {
    return false;
  }
  return (
    buf.get(pos) === b0 &&
    buf.get(pos + usize(1)) === b1 &&
    buf.get(pos + usize(2)) === b2 &&
    buf.get(pos + usize(3)) === b3 &&
    buf.get(pos + usize(4)) === b4
  );
}

// Level codes: 0 = other, 1 = ERROR, 2 = WARN, 3 = INFO.
function classifyLine(buf: Ref<Slice<u8>>, start: usize, end: usize): u8 {
  "use rt";
  requires(start <= end && end <= buf.length);
  ensures((r: u8) => r <= u8(3));

  let level: u8 = u8(0);
  let j: usize = start;
  while (j < end) {
    invariant(j >= start && j <= end && end <= buf.length && level <= u8(3));
    if (level === u8(0)) {
      if (end - j >= usize(5) && match5At(buf, j, u8(69), u8(82), u8(82), u8(79), u8(82))) {
        level = u8(1);
      } else if (end - j >= usize(4) && match4At(buf, j, u8(87), u8(65), u8(82), u8(78))) {
        level = u8(2);
      } else if (end - j >= usize(4) && match4At(buf, j, u8(73), u8(78), u8(70), u8(79))) {
        level = u8(3);
      }
    }
    j = j + usize(1);
  }
  return level;
}

/** Scans a byte buffer in real-time, counting lines, ERROR/WARN/INFO entries, and total bytes. */
export function parseLogBuffer(buf: Ref<Slice<u8>>): LogStats {
  "use rt";
  ensures(
    (r: LogStats) =>
      r.totalBytes === buf.length &&
      r.lines <= r.totalBytes &&
      r.errorCount + r.warnCount + r.infoCount + r.otherCount === r.lines,
  );

  const n: usize = buf.length;
  let i: usize = usize(0);
  let lines: usize = usize(0);
  let errorCount: usize = usize(0);
  let warnCount: usize = usize(0);
  let infoCount: usize = usize(0);
  let otherCount: usize = usize(0);

  while (i < n) {
    invariant(
      i <= n &&
        lines <= i &&
        errorCount + warnCount + infoCount + otherCount === lines,
    );
    const start: usize = i;
    while (i < n && buf.get(i) !== u8(BYTE_LF)) {
      invariant(
        start <= i &&
          i <= n &&
          start < n &&
          lines <= start &&
          errorCount + warnCount + infoCount + otherCount === lines,
      );
      i = i + usize(1);
    }

    let lineEnd: usize = i;
    if (lineEnd > start && buf.get(lineEnd - usize(1)) === u8(BYTE_CR)) {
      lineEnd = lineEnd - usize(1);
    }
    if (i < n) {
      i = i + usize(1);
    }

    const level = classifyLine(buf, start, lineEnd);
    if (level === u8(1)) {
      errorCount = errorCount + usize(1);
    } else if (level === u8(2)) {
      warnCount = warnCount + usize(1);
    } else if (level === u8(3)) {
      infoCount = infoCount + usize(1);
    } else {
      otherCount = otherCount + usize(1);
    }
    lines = lines + usize(1);
  }

  return {
    totalBytes: n,
    lines,
    errorCount,
    warnCount,
    infoCount,
    otherCount,
  };
}
