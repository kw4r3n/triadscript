import { type Capability } from "../../packages/core/src/index.ts";

export let topCounter = 0;

export function badVar(): number {
  var x = 1;
  return x;
}

export function badEq(a: number, b: number): boolean {
  return a == b;
}

export function badAny(x: any): number {
  return typeof x === "number" ? x : 0;
}

export function badAs(x: number): unknown {
  return x as unknown;
}

export function badNonNull(s: string | undefined): number {
  return s!.length;
}

export function badThrow(): number {
  try {
    throw new Error("x");
  } catch {
    return 0;
  }
}

export function badTruthy(n: number): number {
  if (n) {
    return 1;
  }
  return 0;
}

async function ping(): Promise<number> {
  return 1;
}

export async function badPromise(): Promise<void> {
  ping();
}

export function badGlobals(): number {
  console.log("hi");
  const t = Date.now();
  const r = Math.random();
  const parsed: unknown = JSON.parse("1");
  return t + r + (typeof parsed === "number" ? parsed : 0);
}

export interface BadLog extends Capability {
  info(msg: string): void;
}

export function badRtCap(log: BadLog): void {
  "use rt";
  log.info("nope");
}
