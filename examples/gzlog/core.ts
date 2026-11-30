import {
  Result,
  Vec,
  test,
  u32,
  usize,
  type Alloc,
  type Ref,
  type Slice,
  type Test,
  type u8,
} from "@kw4r3n/triad-core";
import {
  FakeClock,
  FakeFs,
  Json,
  MemoryLog,
  type Clock,
  type Fs,
  type Log,
} from "@kw4r3n/triad-std";
import { parseLogBuffer, type LogStats } from "./parse.ts";
import {
  ZlibCodec,
  allocByteVec,
  formatCodecError,
  gzipCompress,
  gzipDecompress,
  type GzipCodec,
} from "./zlib.ts";

export interface GzlogCaps {
  readonly fs: Fs;
  readonly alloc: Alloc;
  readonly log: Log;
  readonly clock: Clock;
  readonly codec: GzipCodec;
}

export interface GzlogReport {
  readonly ok: boolean;
  readonly command: string;
  readonly input: string;
  readonly output?: string;
  readonly rawBytes: number;
  readonly compressedBytes: number;
  readonly crc32Hex: string;
  readonly crc32Match?: boolean;
  readonly stats?: LogStats;
  readonly durationMs: number;
}

function formatCrcHex(crc: u32): string {
  const unsigned = crc >>> 0;
  return `0x${unsigned.toString(16).padStart(8, "0")}`;
}

function encodeUtf8(text: string): Uint8Array {
  const bytes: number[] = [];
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x80) {
      bytes.push(code);
    } else if (code < 0x800) {
      bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const lo = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
      if (lo >= 0xdc00 && lo <= 0xdfff) {
        const cp = 0x10000 + ((code - 0xd800) << 10) + (lo - 0xdc00);
        bytes.push(
          0xf0 | (cp >> 18),
          0x80 | ((cp >> 12) & 0x3f),
          0x80 | ((cp >> 6) & 0x3f),
          0x80 | (cp & 0x3f),
        );
        i += 1;
      } else {
        bytes.push(0xef, 0xbf, 0xbd);
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      bytes.push(0xef, 0xbf, 0xbd);
    } else {
      bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    }
  }
  return new Uint8Array(bytes);
}

function emitReport(log: Log, report: GzlogReport): number {
  const jsonRes = Json.stringify(report);
  if (jsonRes.kind === "err") {
    log.error(`gzlog: failed to serialize JSON report: ${jsonRes.error.message}`);
    return 1;
  }
  log.info(jsonRes.value);
  return 0;
}

function emitFailure(log: Log, command: string, code: string, message: string): number {
  const jsonRes = Json.stringify({
    ok: false,
    command,
    error: { code, message },
  });
  if (jsonRes.kind === "ok") {
    log.error(jsonRes.value);
  } else {
    log.error(`gzlog ${command}: [${code}] ${message}`);
  }
  return 1;
}

const MAX_U32_BYTES = 0xffffffff;

function loadByteVec(
  caps: GzlogCaps,
  command: string,
  path: string,
): Result<Vec<u8>, number> {
  const readRes = caps.fs.readBytes(path);
  if (readRes.kind === "err") {
    return Result.err(emitFailure(caps.log, command, readRes.error.code, readRes.error.message));
  }
  const bytes = readRes.value;
  if (bytes.byteLength > MAX_U32_BYTES) {
    return Result.err(emitFailure(caps.log, command, "EFBIG", `Input '${path}' exceeds 4 GiB limit`));
  }
  const vec = allocByteVec(caps.alloc, usize(bytes.byteLength));
  vec.copyFromBytes(bytes);
  return Result.ok(vec);
}

function cmdCompress(caps: GzlogCaps, inPath: string, outPath: string, startMs: number): number {
  const loadRes = loadByteVec(caps, "compress", inPath);
  if (loadRes.kind === "err") return loadRes.error;
  using inVec = loadRes.value;

  const crc = caps.codec.crc32(caps.alloc, inVec);
  const compRes = caps.codec.compress(caps.alloc, inVec);
  if (compRes.kind === "err") {
    return emitFailure(caps.log, "compress", compRes.error.code, formatCodecError(compRes.error));
  }
  using gzVec = compRes.value;
  const gzBytes = gzVec.toBytes();

  const writeRes = caps.fs.writeBytesAtomic(outPath, gzBytes);
  if (writeRes.kind === "err") {
    return emitFailure(caps.log, "compress", writeRes.error.code, writeRes.error.message);
  }

  return emitReport(caps.log, {
    ok: true,
    command: "compress",
    input: inPath,
    output: outPath,
    rawBytes: inVec.length,
    compressedBytes: gzBytes.byteLength,
    crc32Hex: formatCrcHex(crc),
    durationMs: Math.max(0, caps.clock.nowMs() - startMs),
  });
}

function cmdDecompress(caps: GzlogCaps, inPath: string, outPath: string, startMs: number): number {
  const loadRes = loadByteVec(caps, "decompress", inPath);
  if (loadRes.kind === "err") return loadRes.error;
  using gzVec = loadRes.value;

  const decRes = caps.codec.decompress(caps.alloc, gzVec);
  if (decRes.kind === "err") {
    return emitFailure(caps.log, "decompress", decRes.error.code, formatCodecError(decRes.error));
  }
  using rawVec = decRes.value;
  const crc = caps.codec.crc32(caps.alloc, rawVec);
  const rawBytes = rawVec.toBytes();

  const writeRes = caps.fs.writeBytesAtomic(outPath, rawBytes);
  if (writeRes.kind === "err") {
    return emitFailure(caps.log, "decompress", writeRes.error.code, writeRes.error.message);
  }

  return emitReport(caps.log, {
    ok: true,
    command: "decompress",
    input: inPath,
    output: outPath,
    rawBytes: rawBytes.byteLength,
    compressedBytes: gzVec.length,
    crc32Hex: formatCrcHex(crc),
    durationMs: Math.max(0, caps.clock.nowMs() - startMs),
  });
}

function cmdAnalyze(caps: GzlogCaps, gzPath: string, startMs: number): number {
  const loadRes = loadByteVec(caps, "analyze", gzPath);
  if (loadRes.kind === "err") return loadRes.error;
  using gzVec = loadRes.value;

  const decRes = caps.codec.decompress(caps.alloc, gzVec);
  if (decRes.kind === "err") {
    return emitFailure(caps.log, "analyze", decRes.error.code, formatCodecError(decRes.error));
  }
  using rawVec = decRes.value;
  const crc = caps.codec.crc32(caps.alloc, rawVec);
  const stats = parseLogBuffer(rawVec);

  return emitReport(caps.log, {
    ok: true,
    command: "analyze",
    input: gzPath,
    rawBytes: stats.totalBytes,
    compressedBytes: gzVec.length,
    crc32Hex: formatCrcHex(crc),
    stats,
    durationMs: Math.max(0, caps.clock.nowMs() - startMs),
  });
}

function cmdRoundtrip(caps: GzlogCaps, inPath: string, startMs: number): number {
  const loadRes = loadByteVec(caps, "roundtrip", inPath);
  if (loadRes.kind === "err") return loadRes.error;
  using inVec = loadRes.value;

  const origCrc = caps.codec.crc32(caps.alloc, inVec);
  const compRes = caps.codec.compress(caps.alloc, inVec);
  if (compRes.kind === "err") {
    return emitFailure(caps.log, "roundtrip", compRes.error.code, formatCodecError(compRes.error));
  }
  using gzVec = compRes.value;
  const compressedBytes = gzVec.length;

  const decRes = caps.codec.decompress(caps.alloc, gzVec);
  if (decRes.kind === "err") {
    return emitFailure(caps.log, "roundtrip", decRes.error.code, formatCodecError(decRes.error));
  }
  using outVec = decRes.value;

  const rtCrc = caps.codec.crc32(caps.alloc, outVec);
  const stats = parseLogBuffer(outVec);
  const crc32Match = rtCrc === origCrc && outVec.length === inVec.length;
  if (!crc32Match) {
    return emitFailure(caps.log, "roundtrip", "CRC_MISMATCH", "Roundtrip CRC-32 or length mismatch");
  }

  return emitReport(caps.log, {
    ok: true,
    command: "roundtrip",
    input: inPath,
    rawBytes: stats.totalBytes,
    compressedBytes,
    crc32Hex: formatCrcHex(rtCrc),
    crc32Match: true,
    stats,
    durationMs: Math.max(0, caps.clock.nowMs() - startMs),
  });
}

export function runGzlog(caps: GzlogCaps, args: readonly string[]): number {
  const startMs = caps.clock.nowMs();
  const cmd = args[0];
  if (cmd === "compress") {
    const inPath = args[1];
    const outPath = args[2];
    if (inPath === undefined || outPath === undefined || args.length !== 3) {
      caps.log.error("usage: gzlog compress <in> <out>");
      return 2;
    }
    return cmdCompress(caps, inPath, outPath, startMs);
  }
  if (cmd === "decompress") {
    const inPath = args[1];
    const outPath = args[2];
    if (inPath === undefined || outPath === undefined || args.length !== 3) {
      caps.log.error("usage: gzlog decompress <in.gz> <out>");
      return 2;
    }
    return cmdDecompress(caps, inPath, outPath, startMs);
  }
  if (cmd === "analyze") {
    const gzPath = args[1];
    if (gzPath === undefined || args.length !== 2) {
      caps.log.error("usage: gzlog analyze <file.gz>");
      return 2;
    }
    return cmdAnalyze(caps, gzPath, startMs);
  }
  if (cmd === "roundtrip") {
    const inPath = args[1];
    if (inPath === undefined || args.length !== 2) {
      caps.log.error("usage: gzlog roundtrip <in>");
      return 2;
    }
    return cmdRoundtrip(caps, inPath, startMs);
  }
  caps.log.error("usage: gzlog <compress <in> <out> | decompress <in.gz> <out> | analyze <file.gz> | roundtrip <in>>");
  return 2;
}

function expectReportFields(
  t: Test,
  rawJson: string,
): {
  readonly ok?: unknown;
  readonly command?: unknown;
  readonly rawBytes?: unknown;
  readonly compressedBytes?: unknown;
  readonly lines?: unknown;
  readonly errorCount?: unknown;
  readonly warnCount?: unknown;
  readonly infoCount?: unknown;
  readonly otherCount?: unknown;
} {
  const parsed = Json.parse(rawJson);
  t.eq(parsed.kind, "ok");
  if (parsed.kind !== "ok" || typeof parsed.value !== "object" || parsed.value === null) {
    return {};
  }
  const v = parsed.value;
  const ok = "ok" in v ? v.ok : undefined;
  const command = "command" in v ? v.command : undefined;
  const rawBytes = "rawBytes" in v ? v.rawBytes : undefined;
  const compressedBytes = "compressedBytes" in v ? v.compressedBytes : undefined;
  let lines: unknown;
  let errorCount: unknown;
  let warnCount: unknown;
  let infoCount: unknown;
  let otherCount: unknown;
  if ("stats" in v && typeof v.stats === "object" && v.stats !== null) {
    const st = v.stats;
    if ("lines" in st) lines = st.lines;
    if ("errorCount" in st) errorCount = st.errorCount;
    if ("warnCount" in st) warnCount = st.warnCount;
    if ("infoCount" in st) infoCount = st.infoCount;
    if ("otherCount" in st) otherCount = st.otherCount;
  }
  return {
    ...(ok !== undefined ? { ok } : {}),
    ...(command !== undefined ? { command } : {}),
    ...(rawBytes !== undefined ? { rawBytes } : {}),
    ...(compressedBytes !== undefined ? { compressedBytes } : {}),
    ...(lines !== undefined ? { lines } : {}),
    ...(errorCount !== undefined ? { errorCount } : {}),
    ...(warnCount !== undefined ? { warnCount } : {}),
    ...(infoCount !== undefined ? { infoCount } : {}),
    ...(otherCount !== undefined ? { otherCount } : {}),
  };
}

test("gzlog compress + analyze + roundtrip via FakeFs, FakeClock, MemoryLog, and real zlib FFI", (t: Test) => {
  const sampleLog = [
    "2026-11-30T00:00:01Z INFO service started",
    "2026-11-30T00:00:02Z WARN cache miss on key=alpha",
    "2026-11-30T00:00:03Z ERROR connection reset by peer",
    "2026-11-30T00:00:04Z INFO request finished",
    "plain diagnostic note\r",
  ].join("\n");

  const clock = new FakeClock(1000);
  const fs = new FakeFs({
    clock,
    files: {
      "/logs/app.log": sampleLog,
    },
  });
  const log = new MemoryLog();
  const alloc = t.alloc();
  const codec = new ZlibCodec(t.ffi());
  const caps: GzlogCaps = { fs, alloc, log, clock, codec };

  const compCode = runGzlog(caps, ["compress", "/logs/app.log", "/logs/app.log.gz"]);
  t.eq(compCode, 0);
  t.ok(fs.exists("/logs/app.log.gz"));

  const gzRead = fs.readBytes("/logs/app.log.gz");
  t.eq(gzRead.kind, "ok");
  if (gzRead.kind === "ok") {
    // RFC 1952 gzip header magic bytes 0x1f 0x8b
    t.ok(gzRead.value.byteLength > 10);
    t.eq(gzRead.value[0], 0x1f);
    t.eq(gzRead.value[1], 0x8b);
  }

  clock.advance(15);
  const analyzeCode = runGzlog(caps, ["analyze", "/logs/app.log.gz"]);
  t.eq(analyzeCode, 0);

  const rtCode = runGzlog(caps, ["roundtrip", "/logs/app.log"]);
  t.eq(rtCode, 0);

  const infoEntries = log.entries().filter((e) => e.level === "info");
  const errorEntries = log.entries().filter((e) => e.level === "error");
  t.eq(errorEntries.length, 0);
  t.eq(infoEntries.length, 3);

  const fields = expectReportFields(t, infoEntries[1]?.message ?? "");
  t.eq(fields.ok, true);
  t.eq(fields.command, "analyze");
  t.eq(fields.rawBytes, encodeUtf8(sampleLog).byteLength);
  t.eq(fields.lines, 5);
  t.eq(fields.errorCount, 1);
  t.eq(fields.warnCount, 1);
  t.eq(fields.infoCount, 2);
  t.eq(fields.otherCount, 1);
});

test("gzlog handles empty input, IEEE 802.3 CRC-32 check vector, and corrupt/missing file errors without leaks", (t: Test) => {
  const clock = new FakeClock(500);
  const fs = new FakeFs({
    clock,
    files: {
      "/logs/empty.log": "",
      "/logs/crc.txt": "123456789",
      "/logs/corrupt.gz": new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 0xff, 0xff]),
    },
  });
  const log = new MemoryLog();
  const alloc = t.alloc();
  const codec = new ZlibCodec(t.ffi());
  const caps: GzlogCaps = { fs, alloc, log, clock, codec };

  // Standard IEEE 802.3 CRC-32 check vector: crc32("123456789") === 0xcbf43926
  const crcBytes = encodeUtf8("123456789");
  using crcVec = allocByteVec(alloc, usize(crcBytes.byteLength));
  crcVec.copyFromBytes(crcBytes);
  t.eq(codec.crc32(alloc, crcVec), u32(0xcbf43926));

  // Empty buffer roundtrip + parseLogBuffer
  t.eq(runGzlog(caps, ["roundtrip", "/logs/empty.log"]), 0);
  const infoAfterEmpty = log.entries().filter((e) => e.level === "info");
  const emptyFields = expectReportFields(t, infoAfterEmpty[0]?.message ?? "");
  t.eq(emptyFields.rawBytes, 0);
  t.eq(emptyFields.lines, 0);
  t.eq(emptyFields.errorCount, 0);
  t.eq(emptyFields.warnCount, 0);
  t.eq(emptyFields.infoCount, 0);
  t.eq(emptyFields.otherCount, 0);

  // Corrupt gzip fails cleanly with non-zero exit code and DATA_ERROR
  t.eq(runGzlog(caps, ["analyze", "/logs/corrupt.gz"]), 1);
  const errsAfterCorrupt = log.entries().filter((e) => e.level === "error");
  t.ok(errsAfterCorrupt.length >= 1);
  t.ok((errsAfterCorrupt[0]?.message ?? "").includes("DATA_ERROR"));

  // Missing input file & bad CLI usage
  t.eq(runGzlog(caps, ["compress", "/logs/missing.log", "/logs/out.gz"]), 1);
  t.eq(runGzlog(caps, ["unknown"]), 2);
});

test("gzlog decompression & compression handle multi-chunk streams (>16 KiB) with zero leaks", (t: Test) => {
  const clock = new FakeClock(0);
  const lines: string[] = [];
  for (let i = 0; i < 600; i += 1) {
    const lvl = i % 5 === 0 ? "ERROR" : i % 3 === 0 ? "WARN" : "INFO";
    lines.push(`2026-11-30T00:00:00Z ${lvl} event_seq=${i} payload=0123456789abcdef0123456789abcdef`);
  }
  const bigText = lines.join("\n") + "\n";
  const fs = new FakeFs({
    clock,
    files: { "/logs/big.log": bigText },
  });
  const log = new MemoryLog();
  const caps: GzlogCaps = {
    fs,
    alloc: t.alloc(),
    log,
    clock,
    codec: new ZlibCodec(t.ffi()),
  };

  t.eq(runGzlog(caps, ["compress", "/logs/big.log", "/logs/big.log.gz"]), 0);
  t.eq(runGzlog(caps, ["analyze", "/logs/big.log.gz"]), 0);
  t.eq(runGzlog(caps, ["roundtrip", "/logs/big.log"]), 0);

  const infoEntries = log.entries().filter((e) => e.level === "info");
  const errorEntries = log.entries().filter((e) => e.level === "error");
  t.eq(errorEntries.length, 0);

  const fields = expectReportFields(t, infoEntries[1]?.message ?? "");
  const rawBytes = typeof fields.rawBytes === "number" ? fields.rawBytes : 0;
  const compressedBytes = typeof fields.compressedBytes === "number" ? fields.compressedBytes : 0;
  t.ok(rawBytes > 32768);
  t.ok(compressedBytes > 0 && compressedBytes < rawBytes);
  t.eq(fields.lines, 600);
  t.eq(fields.errorCount, 120);
  t.eq(fields.warnCount, 160);
  t.eq(fields.infoCount, 320);
  t.eq(fields.otherCount, 0);

  t.eq(runGzlog(caps, ["decompress", "/logs/big.log.gz", "/logs/big.out.log"]), 0);
  const origBytes = fs.readBytes("/logs/big.log");
  const outBytes = fs.readBytes("/logs/big.out.log");
  t.eq(origBytes, outBytes);
});

test("gzlog Resource.ownWith and flat Drop unwind cleanly with zero leaks on T006 OOM trap", (t: Test) => {
  const alloc = t.alloc();
  const ffi = t.ffi();
  const seed = encodeUtf8("INFO hello\nERROR world\n");
  using seedVec = allocByteVec(alloc, usize(seed.byteLength));
  seedVec.copyFromBytes(seed);

  const compRes = gzipCompress(alloc, ffi, seedVec);
  t.eq(compRes.kind, "ok");
  if (compRes.kind !== "ok") return;
  using gzVec = compRes.value;

  // Tight budget allows z_stream box (112 B) + deflate/inflate setup, then traps T006 inside Vec allocation.
  t.traps("T006", () => {
    t.withAllocBudget({ maxLiveDelta: 128 }, () => {
      const r = gzipCompress(alloc, ffi, seedVec);
      if (r.kind === "ok") r.value.dispose();
    });
  });
  t.traps("T006", () => {
    t.withAllocBudget({ maxLiveDelta: 128 }, () => {
      const r = gzipDecompress(alloc, ffi, gzVec);
      if (r.kind === "ok") r.value.dispose();
    });
  });
});

test("gzlog parseLogBuffer and gzip roundtrip invariants hold for arbitrary byte slices", (t: Test) => {
  const alloc = t.alloc();
  const ffi = t.ffi();

  t.forAll(
    (s: Ref<Slice<u8>>) => {
      const stats = parseLogBuffer(s);
      t.eq(stats.totalBytes, s.length);
      t.ok(stats.lines <= stats.totalBytes);
      t.eq(stats.errorCount + stats.warnCount + stats.infoCount + stats.otherCount, stats.lines);

      const comp = gzipCompress(alloc, ffi, s);
      t.eq(comp.kind, "ok");
      if (comp.kind !== "ok") return;
      using gz = comp.value;
      const dec = gzipDecompress(alloc, ffi, gz);
      t.eq(dec.kind, "ok");
      if (dec.kind !== "ok") return;
      using back = dec.value;
      t.eq(back.toBytes(), s.toBytes());
    },
    { runs: 40 },
  );
});
