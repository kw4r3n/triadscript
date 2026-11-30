import {
  type Alloc,
  type Capability,
  type Ref,
  Result,
  type Slice,
  Vec,
  f32,
  type i64,
  requires,
  type usize,
} from "@kw4r3n/triad-core";
import { Json } from "@kw4r3n/triad-std";

export interface AppLog extends Capability {
  info(msg: string): void;
}

export class Base {
  readonly tag: string;
  constructor(tag: string) {
    this.tag = tag;
  }
}

export class Derived extends Base {
  readonly code: number;
  constructor(tag: string, code: number) {
    super(tag);
    this.code = code;
  }
}

export interface SampleCfg {
  readonly prefix?: string;
}

export function formatTag(
  cfg: SampleCfg,
  xs: readonly number[],
  rawJson: string,
): Result<string, string> {
  const prefix = cfg.prefix === undefined ? "ok" : cfg.prefix;
  const first = xs[0];
  if (first === undefined) return Result.err("empty");
  const found = prefix.indexOf("x");
  const parsed = Json.parse(rawJson);
  if (parsed.kind === "err") return Result.err(parsed.error.message);
  const count: i64 = 1n;
  const item = new Derived(prefix, first);
  return Result.ok(`${item.tag}:${item.code}:${found === -1 ? "none" : "hit"}:${count.toString()}`);
}

export function sumSlice(xs: Ref<Slice<f32>>): f32 {
  "use rt";
  requires(xs.length > 0);
  let acc: f32 = 0;
  for (let i: usize = 0; i < xs.length; i += 1) {
    acc = acc + xs.get(i);
  }
  return acc;
}

export function dotWithScratch(alloc: Alloc, n: usize, early: boolean): f32 {
  "use owned";
  const buf = Vec.create<f32>(alloc, n);
  for (let i: usize = 0; i < n; i += 1) {
    buf.push(f32(i + 1));
  }
  if (early) {
    return buf.get(0);
  }
  return sumSlice(buf);
}

export function runWorkflow(log: AppLog, alloc: Alloc, n: usize, early: boolean): f32 {
  const res = dotWithScratch(alloc, n, early);
  log.info(`sum=${res}`);
  return res;
}
