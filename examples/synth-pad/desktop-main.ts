import { createSdlAudio } from "@kw4r3n/triad-audio/sdl";
import { Result, type HostCaps } from "@kw4r3n/triad-core";
import { createSdlDisplay } from "@kw4r3n/triad-display/sdl";
import { createNodeStd } from "@kw4r3n/triad-std/node";
import { runSynthPad, type SynthPadOptions } from "./core.ts";

function parsePositiveInt(raw: string, flag: string): Result<number, string> {
  if (raw.length === 0 || !/^[0-9]+$/.test(raw)) {
    return Result.err(`invalid ${flag} '${raw}' (expected positive integer)`);
  }
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) {
    return Result.err(`invalid ${flag} '${raw}' (expected integer >= 1)`);
  }
  return Result.ok(n);
}

function parseDesktopArgs(args: readonly string[]): Result<SynthPadOptions, string> {
  let maxFrames: number | undefined;
  let sampleRate: number | undefined;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    if (arg.startsWith("--frames=")) {
      const res = parsePositiveInt(arg.slice(9), "--frames");
      if (res.kind === "err") return res;
      maxFrames = res.value;
    } else if (arg === "--frames") {
      const next = args[i + 1];
      if (next === undefined) return Result.err("missing value for --frames");
      const res = parsePositiveInt(next, "--frames");
      if (res.kind === "err") return res;
      maxFrames = res.value;
      i += 1;
    } else if (arg.startsWith("--sample-rate=")) {
      const res = parsePositiveInt(arg.slice(14), "--sample-rate");
      if (res.kind === "err") return res;
      sampleRate = res.value;
    } else if (arg === "--sample-rate") {
      const next = args[i + 1];
      if (next === undefined) return Result.err("missing value for --sample-rate");
      const res = parsePositiveInt(next, "--sample-rate");
      if (res.kind === "err") return res;
      sampleRate = res.value;
      i += 1;
    } else {
      return Result.err(`unknown argument '${arg}'`);
    }
  }

  return Result.ok({
    ...(maxFrames !== undefined ? { maxFrames } : {}),
    ...(sampleRate !== undefined ? { sampleRate } : {}),
  });
}

export async function main(host: HostCaps): Promise<number> {
  const std = createNodeStd(host);
  const parsed = parseDesktopArgs(host.args);
  if (parsed.kind === "err") {
    std.log.error(`synth-pad: ${parsed.error} (usage: [--frames=N] [--sample-rate=N])`);
    return 2;
  }

  const display = createSdlDisplay(host);
  const audio = createSdlAudio(host);
  const res = await runSynthPad(
    {
      display,
      audio,
      alloc: host.alloc,
      log: std.log,
    },
    parsed.value,
  );
  if (res.kind === "err") {
    std.log.error(`synth-pad failed [${res.error.code}]: ${res.error.message}`);
    return 1;
  }

  std.log.info(
    `synth-pad: finished frames=${res.value.framesRendered} freq=${Math.round(res.value.finalFreqHz)}Hz waveform=${res.value.waveform} muted=${String(res.value.muted)}`,
  );
  return 0;
}
