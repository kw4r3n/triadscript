import { Result, f64, i32, panic, type HostCaps, type Port, type RingTx } from "@kw4r3n/triad-core";
import type { AudioStream } from "@kw4r3n/triad-audio";
import { createWebAudio, type WebAudioOptions } from "@kw4r3n/triad-audio/web";
import { Url, type HttpClient, type IoError } from "@kw4r3n/triad-std";
import { createBrowserStd } from "@kw4r3n/triad-std/browser";
import {
  formatPresetJson,
  parseSynthPreset,
  validateSynthPreset,
  type SynthPreset,
} from "./shared.ts";
import {
  createSynthBundle,
  presetToSynthCmd,
  synthKernel,
  waveformToCode,
  type SynthCmd,
} from "./dsp.ts";

export interface StartSynthOptions {
  readonly apiBaseUrl?: string;
  readonly webAudio?: WebAudioOptions;
}

export interface RunningSynth {
  readonly preset: SynthPreset;
  readonly stream: AudioStream;
  updatePreset(next: SynthPreset): Promise<Result<SynthPreset, string>>;
  syncPreset(): Promise<Result<SynthPreset, string>>;
  stop(): Promise<void>;
}

type SynthStartFailure =
  | { readonly kind: "http"; readonly message: string }
  | { readonly kind: "audio"; readonly preset: SynthPreset; readonly error: IoError };

function resolvePresetUrl(apiBaseUrl?: string): Result<string, string> {
  if (apiBaseUrl === undefined || apiBaseUrl.length === 0) {
    return Result.ok("/api/preset");
  }
  const resolved = Url.resolve(apiBaseUrl, "/api/preset");
  if (resolved.kind === "err") {
    return Result.err(`invalid apiBaseUrl '${apiBaseUrl}': ${resolved.error.message}`);
  }
  return Result.ok(resolved.value);
}

async function fetchPreset(http: HttpClient, presetUrl: string): Promise<Result<SynthPreset, string>> {
  const resp = await http.fetch(presetUrl);
  if (resp.kind === "err") {
    return Result.err(`GET ${presetUrl} failed [${resp.error.code}]: ${resp.error.message}`);
  }
  if (resp.value.status < 200 || resp.value.status >= 300) {
    return Result.err(`GET ${presetUrl} returned HTTP ${resp.value.status}`);
  }
  return parseSynthPreset(resp.value.text());
}

async function postPreset(
  http: HttpClient,
  presetUrl: string,
  preset: SynthPreset,
): Promise<Result<SynthPreset, string>> {
  const jsonRes = formatPresetJson(preset);
  if (jsonRes.kind === "err") {
    return jsonRes;
  }
  const resp = await http.fetch({
    url: presetUrl,
    method: "POST",
    headers: { "content-type": "application/json" },
    body: jsonRes.value,
  });
  if (resp.kind === "err") {
    return Result.err(`POST ${presetUrl} failed [${resp.error.code}]: ${resp.error.message}`);
  }
  if (resp.value.status < 200 || resp.value.status >= 300) {
    return Result.err(`POST ${presetUrl} returned HTTP ${resp.value.status}`);
  }
  return parseSynthPreset(resp.value.text());
}

async function ringTxWorker(
  port: Port<boolean, SynthCmd>,
  tx: RingTx<SynthCmd>,
): Promise<void> {
  using _tx = tx;
  while (true) {
    const cmd = await port.recv();
    if (cmd === undefined || cmd.waveform < i32(0)) {
      return;
    }
    port.send(_tx.push(cmd));
  }
}

async function startSynthResult(
  host: HostCaps,
  opts?: StartSynthOptions,
): Promise<Result<RunningSynth, SynthStartFailure>> {
  const std = createBrowserStd(host);
  const urlRes = resolvePresetUrl(opts?.apiBaseUrl);
  if (urlRes.kind === "err") {
    return Result.err({ kind: "http", message: urlRes.error });
  }
  const presetUrl = urlRes.value;

  const presetRes = await fetchPreset(std.http, presetUrl);
  if (presetRes.kind === "err") {
    return Result.err({ kind: "http", message: presetRes.error });
  }
  const initialPreset = presetRes.value;

  const audio = createWebAudio(host, opts?.webAudio);
  const devRes = await audio.openDevice({ sampleRate: initialPreset.sampleRate, channels: 1 });
  if (devRes.kind === "err") {
    return Result.err({ kind: "audio", preset: initialPreset, error: devRes.error });
  }
  const device = devRes.value;

  const { tx, state } = createSynthBundle(
    host.alloc,
    waveformToCode(initialPreset.waveform),
    f64(initialPreset.freqHz),
    f64(initialPreset.gain),
    f64(device.sampleRate),
  );

  const openRes = await device.openStream(synthKernel, state);
  if (openRes.kind === "err") {
    state.dispose();
    tx.dispose();
    await device.close();
    return Result.err({ kind: "audio", preset: initialPreset, error: openRes.error });
  }

  const stream = openRes.value;
  const startRes = await stream.start();
  if (startRes.kind === "err") {
    await device.close();
    tx.dispose();
    return Result.err({ kind: "audio", preset: initialPreset, error: startRes.error });
  }

  const bridge = host.spawn.isolate(ringTxWorker, tx);
  let stopped = false;

  const pushViaBridge = async (next: SynthPreset): Promise<Result<SynthPreset, string>> => {
    if (stopped) {
      return Result.err("synth is stopped");
    }
    bridge.send(presetToSynthCmd(next));
    const ok = await bridge.recv();
    if (ok !== true) {
      return Result.err("synth command ring is full or closed");
    }
    return Result.ok(next);
  };

  return Result.ok({
    preset: initialPreset,
    stream,
    async updatePreset(next: SynthPreset): Promise<Result<SynthPreset, string>> {
      if (stopped) {
        return Result.err("synth is stopped");
      }
      const valid = validateSynthPreset(next);
      if (valid.kind === "err") {
        return valid;
      }
      const saved = await postPreset(std.http, presetUrl, valid.value);
      if (saved.kind === "err") {
        return saved;
      }
      return await pushViaBridge(saved.value);
    },
    async syncPreset(): Promise<Result<SynthPreset, string>> {
      if (stopped) {
        return Result.err("synth is stopped");
      }
      const fetched = await fetchPreset(std.http, presetUrl);
      if (fetched.kind === "err") {
        return fetched;
      }
      return await pushViaBridge(fetched.value);
    },
    async stop(): Promise<void> {
      if (stopped) {
        return;
      }
      stopped = true;
      bridge.close();
      await device.close();
    },
  });
}

export async function startSynth(host: HostCaps, opts?: StartSynthOptions): Promise<RunningSynth> {
  const res = await startSynthResult(host, opts);
  if (res.kind === "err") {
    if (res.error.kind === "audio") {
      return panic(`web-synth audio failed [${res.error.error.code}]: ${res.error.error.message}`);
    }
    return panic(`web-synth init failed: ${res.error.message}`);
  }
  return res.value;
}

export async function main(host: HostCaps): Promise<void> {
  const std = createBrowserStd(host);
  const res = await startSynthResult(host);
  if (res.kind === "err") {
    if (res.error.kind === "audio") {
      std.log.warn(
        `web-synth: audio output unavailable (${res.error.error.code}: ${res.error.error.message}); preset ${res.error.preset.waveform} ${res.error.preset.freqHz}Hz loaded`,
      );
      return;
    }
    std.log.error(`web-synth: ${res.error.message}`);
    return panic(`web-synth boot failed: ${res.error.message}`);
  }
  std.log.info(
    `web-synth: started ${res.value.preset.waveform} ${res.value.preset.freqHz}Hz @ ${res.value.stream.sampleRate}Hz`,
  );
}
