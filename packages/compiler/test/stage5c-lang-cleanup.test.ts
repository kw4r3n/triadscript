import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, test } from "vitest";
import { trap } from "@kw4r3n/triad-core";
import {
  buildAndLoadNativeAddon,
  buildAndLoadWasmModule,
  checkFile,
  emitNodeAddonC,
  lowerFileToIr,
  mutateFile,
  runTestFile,
  shutdownSmt,
} from "../src/index.ts";
import { narrowTaggedByKind } from "../src/strict-context.ts";
import {
  cLayoutKey,
  canonicalStrictTypeKey,
  isAssignableStrictType,
  mutT,
  numT,
  refT,
  sameStrictType,
  strLitT,
  taggedUnionT,
} from "../src/strict-types.ts";
import {
  REPO_ROOT,
  expectTrapCode,
  parseNdjson,
  runCli,
  useSharedTsSession,
  writeStrictConfig,
} from "./helpers.ts";

const CORE_ENTRY = resolve(REPO_ROOT, "packages/core/src/index.ts");
const { getSession, makeTempDir } = useSharedTsSession("triad-stage5c-");

function writeStrictProject(dir: string): string {
  return writeStrictConfig(dir, {
    module: "ESNext",
    moduleResolution: "Bundler",
    paths: { "@kw4r3n/triad-core": [CORE_ENTRY] },
  });
}

afterAll(async () => {
  await shutdownSmt();
});

describe("Stage 5C-1b: arbitrary readonly string-literal taggedUnion discriminants", () => {
  test("type/tag/status/kind/default discriminants: narrowing, switch+default, shared fields, OwnedStruct, Ref/Mut helper, Result coexistence, and C+Wasm parity", async () => {
    const dir = makeTempDir("triad-5c-tu-ok-");
    writeStrictProject(dir);
    const file = join(dir, "unions_ok.ts");
    writeFileSync(
      file,
      `
import {
  OwnedStruct, Result, i32, test,
  type Mut, type Ref, type i32 as I32,
} from "@kw4r3n/triad-core";

type TypeEv =
  | { readonly type: "a"; readonly seq: I32; readonly val: I32 }
  | { readonly type: "b"; readonly seq: I32; readonly flag: boolean }
  | { readonly type: "c"; readonly seq: I32; readonly delta: I32 };

type TagCmd =
  | { readonly tag: "ok"; readonly code: I32 }
  | { readonly tag: "err"; readonly retry: boolean };

type Status =
  | { readonly status: "idle" }
  | { readonly status: "busy"; readonly pct: I32 }
  | { readonly status: "done"; readonly total: I32 };

type CKeyDisc =
  | { readonly default: "on"; readonly level: I32 }
  | { readonly default: "off" };

const DEF_EV: TypeEv = { type: "a", seq: i32(10), val: i32(5) };

function partialIfSwitchType(ev: TypeEv): I32 {
  "use rt";
  const seqBonus: I32 = ev.seq;
  if (ev.type === "a") {
    return seqBonus + ev.val;
  }
  switch (ev.type) {
    case "b":
      return seqBonus + (ev.flag ? i32(20) : i32(2));
    case "c":
      return seqBonus + ev.delta;
  }
}

function neqPartialType(ev: TypeEv): I32 {
  "use rt";
  if (ev.type !== "a") {
    return ev.seq + (ev.type === "b" ? (ev.flag ? i32(7) : i32(1)) : ev.delta);
  }
  return ev.val;
}

function switchDefaultStatus(st: Status): I32 {
  "use rt";
  switch (st.status) {
    case "idle":
      return i32(0);
    default:
      switch (st.status) {
        case "busy":
          return st.pct;
        case "done":
          return st.total + i32(1000);
      }
  }
}

function handleTagAndResult(cmd: TagCmd, res: Result<I32, I32>): I32 {
  "use rt";
  const c: I32 = cmd.tag === "ok" ? cmd.code : cmd.retry ? i32(-1) : i32(-2);
  const r: I32 = res.kind === "ok" ? res.value : res.error;
  return c + r;
}

function readCKeyDisc(d: CKeyDisc): I32 {
  "use rt";
  return d.default === "on" ? d.level : i32(-1);
}

function readBoxEv(box: Ref<OwnedStruct<{ ev: TypeEv; cmd: TagCmd }>>): I32 {
  "use rt";
  const cmd = box.cmd;
  return partialIfSwitchType(box.ev) + (cmd.tag === "ok" ? cmd.code : i32(0));
}

function makeEvBox(ev: TypeEv, cmd: TagCmd): OwnedStruct<{ ev: TypeEv; cmd: TagCmd }> {
  "use owned";
  return OwnedStruct.create<{ ev: TypeEv; cmd: TagCmd }>({ ev, cmd });
}

function updateBoxEv(box: Mut<OwnedStruct<{ ev: TypeEv; cmd: TagCmd }>>, next: TypeEv): void {
  "use rt";
  box.ev = next;
}

test("arbitrary discriminants C/Wasm parity", (t) => {
  t.eq(partialIfSwitchType(DEF_EV), i32(15));
  t.eq(partialIfSwitchType({ type: "b", seq: i32(3), flag: true }), i32(23));
  t.eq(partialIfSwitchType({ type: "c", seq: i32(4), delta: i32(9) }), i32(13));
  t.eq(neqPartialType({ type: "a", seq: i32(1), val: i32(99) }), i32(99));
  t.eq(neqPartialType({ type: "b", seq: i32(10), flag: false }), i32(11));
  t.eq(neqPartialType({ type: "c", seq: i32(10), delta: i32(6) }), i32(16));

  t.eq(switchDefaultStatus({ status: "idle" }), i32(0));
  t.eq(switchDefaultStatus({ status: "busy", pct: i32(42) }), i32(42));
  t.eq(switchDefaultStatus({ status: "done", total: i32(55) }), i32(1055));

  t.eq(
    handleTagAndResult({ tag: "ok", code: i32(7) }, Result.ok(i32(3))),
    i32(10),
  );
  t.eq(
    handleTagAndResult({ tag: "err", retry: true }, Result.err(i32(-9))),
    i32(-10),
  );

  t.eq(readCKeyDisc({ default: "on", level: i32(88) }), i32(88));
  t.eq(readCKeyDisc({ default: "off" }), i32(-1));

  using box = makeEvBox(
    { type: "b", seq: i32(2), flag: false },
    { tag: "ok", code: i32(100) },
  );
  t.eq(readBoxEv(box), i32(104));
  updateBoxEv(box, { type: "c", seq: i32(5), delta: i32(6) });
  t.eq(readBoxEv(box), i32(111));
});
`,
      "utf8",
    );

    const chk = checkFile(file);
    expect(chk.diagnostics).toEqual([]);

    const run = await runTestFile(file, { backend: "both" });
    expect(run.diagnostics).toEqual([]);
    expect(run.results).toHaveLength(1);
    expect(run.results[0]!.ok, run.results[0]!.failure).toBe(true);

    // Direct helper check: Ref/Mut wrapper + discriminant preservation in narrowTaggedByKind
    const tu = taggedUnionT(
      [
        {
          tag: "a",
          fields: [
            { name: "type", type: strLitT("a"), readonly: true },
            { name: "x", type: numT("i32"), readonly: true },
          ],
        },
        {
          tag: "b",
          fields: [
            { name: "type", type: strLitT("b"), readonly: true },
            { name: "y", type: numT("i32"), readonly: true },
          ],
        },
        {
          tag: "c",
          fields: [
            { name: "type", type: strLitT("c"), readonly: true },
            { name: "z", type: numT("i32"), readonly: true },
          ],
        },
      ],
      "type",
    );
    const refNarrow = narrowTaggedByKind(refT(tu), "a");
    expect(refNarrow?.matched.k).toBe("ref");
    expect(refNarrow?.rest.k).toBe("ref");
    if (refNarrow?.rest.k === "ref" && refNarrow.rest.inner.k === "taggedUnion") {
      expect(refNarrow.rest.inner.discriminant).toBe("type");
    }
    const mutNarrow = narrowTaggedByKind(mutT(tu), "b");
    expect(mutNarrow?.matched.k).toBe("mut");
    expect(mutNarrow?.rest.k).toBe("mut");
  }, 45_000);

  test("C N-API & Wasm boundary marshaling/T003 traps and union inequality across discriminant names", () => {
    const dir = makeTempDir("triad-5c-boundary-");
    writeStrictProject(dir);
    const file = join(dir, "boundary.ts");
    writeFileSync(
      file,
      `
import { Result, type i32 } from "@kw4r3n/triad-core";

export type TypeEv =
  | { readonly type: "a"; readonly v: i32 }
  | { readonly type: "b"; readonly msg: "fast" | "safe" };

export type Status =
  | { readonly status: "idle" }
  | { readonly status: "active"; readonly count: i32 };

export type CKeyDisc =
  | { readonly default: "yes"; readonly n: i32 }
  | { readonly default: "no" };

export function echoTypeEv(e: TypeEv): TypeEv {
  "use rt";
  if (e.type === "a") return { type: "a", v: e.v + 1 };
  return { type: "b", msg: e.msg === "fast" ? "safe" : "fast" };
}

export function echoStatus(s: Status): Status {
  "use rt";
  return s.status === "idle" ? { status: "active", count: 1 } : { status: "idle" };
}

export function echoCKeyDisc(d: CKeyDisc): CKeyDisc {
  "use rt";
  return d.default === "yes" ? { default: "no" } : { default: "yes", n: 9 };
}

export function echoResult(r: Result<i32, i32>): Result<i32, i32> {
  "use rt";
  return r;
}
`,
      "utf8",
    );

    const lowered = lowerFileToIr(file);
    expect(lowered.diagnostics).toEqual([]);
    const cCache = join(dir, "c-cache");
    const wCache = join(dir, "w-cache");
    mkdirSync(cCache, { recursive: true });
    mkdirSync(wCache, { recursive: true });
    chmodSync(cCache, 0o700);
    chmodSync(wCache, 0o700);

    const { addon: cAddon } = buildAndLoadNativeAddon(emitNodeAddonC(lowered.ir!), { cacheDir: cCache });
    const { addon: wAddon } = buildAndLoadWasmModule(lowered.ir!, { cacheDir: wCache });

    for (const addon of [cAddon, wAddon]) {
      const inst = addon.createInstance({ trap });
      expect(inst.echoTypeEv!({ type: "a", v: 7 })).toEqual({ type: "a", v: 8 });
      expect(inst.echoTypeEv!({ type: "b", msg: "fast" })).toEqual({ type: "b", msg: "safe" });
      expect(inst.echoStatus!({ status: "idle" })).toEqual({ status: "active", count: 1 });
      expect(inst.echoStatus!({ status: "active", count: 5 })).toEqual({ status: "idle" });
      expect(inst.echoCKeyDisc!({ default: "yes", n: 4 })).toEqual({ default: "no" });
      expect(inst.echoCKeyDisc!({ default: "no" })).toEqual({ default: "yes", n: 9 });
      expect(inst.echoResult!({ kind: "ok", value: 11 })).toEqual({ kind: "ok", value: 11 });

      // T003 on wrong discriminant property name, unknown tag value, or non-string tag
      expectTrapCode(() => inst.echoTypeEv!({ kind: "a", v: 7 }), "T003");
      expectTrapCode(() => inst.echoTypeEv!({ type: "unknown", v: 7 }), "T003");
      expectTrapCode(() => inst.echoTypeEv!({ type: 123, v: 7 }), "T003");
      expectTrapCode(() => inst.echoStatus!({ type: "idle" }), "T003");
      expectTrapCode(() => inst.echoStatus!({ status: "paused" }), "T003");
    }

    // Union inequality across distinct discriminant names even with matching variant tags & payload types
    const uType = taggedUnionT(
      [
        {
          tag: "a",
          fields: [
            { name: "type", type: strLitT("a"), readonly: true },
            { name: "x", type: numT("i32"), readonly: true },
          ],
        },
        {
          tag: "b",
          fields: [
            { name: "type", type: strLitT("b"), readonly: true },
            { name: "x", type: numT("i32"), readonly: true },
          ],
        },
      ],
      "type",
    );
    const uTag = taggedUnionT(
      [
        {
          tag: "a",
          fields: [
            { name: "tag", type: strLitT("a"), readonly: true },
            { name: "x", type: numT("i32"), readonly: true },
          ],
        },
        {
          tag: "b",
          fields: [
            { name: "tag", type: strLitT("b"), readonly: true },
            { name: "x", type: numT("i32"), readonly: true },
          ],
        },
      ],
      "tag",
    );
    expect(sameStrictType(uType, uTag)).toBe(false);
    expect(isAssignableStrictType(uType, uTag)).toBe(false);
    expect(isAssignableStrictType(uTag, uType)).toBe(false);
    expect(canonicalStrictTypeKey(uType)).not.toBe(canonicalStrictTypeKey(uTag));
    expect(cLayoutKey(uType)).not.toBe(cLayoutKey(uTag));
  }, 45_000);

  test("t.forAll (gendesc), triad prove --strict (SMT), and triad mutate over arbitrary discriminants", async () => {
    const dir = makeTempDir("triad-5c-tools-");
    writeStrictProject(dir);

    // 1. t.forAll (gendesc) over `type` and `status` unions
    const forAllFile = join(dir, "forall_tu.ts");
    writeFileSync(
      forAllFile,
      `
import { i32, test, type Vec, type i32 as I32 } from "@kw4r3n/triad-core";

type Shape =
  | { readonly type: "dot"; readonly r: I32 }
  | { readonly type: "rect"; readonly w: I32; readonly h: I32 };

type Status =
  | { readonly status: "idle" }
  | { readonly status: "busy"; readonly pct: I32 };

function score(s: Shape): I32 {
  "use rt";
  return s.type === "dot" ? i32(1) : i32(2);
}

test("forAll over arbitrary discriminants", (t) => {
  t.forAll((s: Shape, v: Vec<Shape>, st: Status) => {
    const k = score(s);
    t.ok(k === 1 || k === 2);
    t.ok(v.length >= 0);
    t.ok(st.status === "idle" || (st.status === "busy" && typeof st.pct === "number"));
  });
});

test("shrink type-discriminated union", (t) => {
  t.forAll((s: Shape) => s.type !== "rect");
});
`,
      "utf8",
    );
    const forAllRun = await runTestFile(forAllFile, { backend: "both" });
    expect(forAllRun.diagnostics).toEqual([]);
    expect(forAllRun.results).toHaveLength(2);
    expect(forAllRun.results[0]!.ok, forAllRun.results[0]!.failure).toBe(true);
    expect(forAllRun.results[1]!.ok).toBe(false);
    expect(forAllRun.results[1]!.failure).toContain('"type":"rect"');

    // 2. triad prove --strict over `status`-discriminated union
    const proveFile = join(dir, "prove_status.ts");
    writeFileSync(
      proveFile,
      `
import { ensures, i32, requires, type i32 as I32 } from "@kw4r3n/triad-core";

type Status =
  | { readonly status: "idle" }
  | { readonly status: "busy"; readonly pct: I32 }
  | { readonly status: "done"; readonly total: I32 };

export function statusProgress(s: Status): I32 {
  "use rt";
  requires(
    s.status === "busy"
      ? s.pct >= 0 && s.pct <= 100
      : s.status === "done"
        ? s.total >= 0 && s.total <= 1000
        : true,
  );
  ensures((r: I32) => r >= 0 && r <= 1000);
  switch (s.status) {
    case "idle":
      return i32(0);
    case "busy":
      return s.pct;
    case "done":
      return s.total;
  }
}
`,
      "utf8",
    );
    const proveCli = await runCli(["prove", "--strict", "--no-cache", "--json", proveFile]);
    expect(proveCli.code, proveCli.stderr).toBe(0);
    const proveEvents = parseNdjson<{ kind: string; failed?: number; unknown?: number }>(proveCli.stdout);
    expect(proveEvents.find((e) => e.kind === "prove-summary")).toMatchObject({ failed: 0, unknown: 0 });

    // 3. triad mutate over `tag`-discriminated union
    const mutFile = join(dir, "mutate_tag.ts");
    writeFileSync(
      mutFile,
      `
import { i32, test, type i32 as I32 } from "@kw4r3n/triad-core";

type TagOp =
  | { readonly tag: "inc"; readonly step: I32 }
  | { readonly tag: "dec"; readonly step: I32 }
  | { readonly tag: "reset" };

export function applyTagOp(cur: I32, op: TagOp): I32 {
  "use rt";
  switch (op.tag) {
    case "inc":
      return cur + op.step;
    case "dec":
      return cur - op.step;
    case "reset":
      return i32(0);
  }
}

test("applyTagOp kills mutants", (t) => {
  t.eq(applyTagOp(i32(10), { tag: "inc", step: i32(3) }), i32(13));
  t.eq(applyTagOp(i32(10), { tag: "dec", step: i32(4) }), i32(6));
  t.eq(applyTagOp(i32(10), { tag: "reset" }), i32(0));
});
`,
      "utf8",
    );
    const mutRes = await mutateFile(mutFile, { session: getSession(), cache: false });
    expect(mutRes.diagnostics).toEqual([]);
    expect(mutRes.baselineFailure).toBeUndefined();
    expect(mutRes.mutants.length).toBeGreaterThanOrEqual(3);
    expect(mutRes.summary.killed).toBeGreaterThanOrEqual(2);
  }, 60_000);

  test("E4002 rejects non-readonly, non-strLit, disjoint, duplicate, ambiguous (2+ competing), and mismatched discriminants", () => {
    const dir = makeTempDir("triad-5c-bad-");
    writeStrictProject(dir);

    const badFile = join(dir, "bad_discriminants.ts");
    writeFileSync(
      badFile,
      `
import type { i32 } from "@kw4r3n/triad-core";

type NonReadonly =
  | { type: "a"; readonly x: i32 }
  | { type: "b"; readonly y: i32 };

type NonStrLit =
  | { readonly ok: true; readonly x: i32 }
  | { readonly ok: false; readonly y: i32 };

type DisjointNames =
  | { readonly type: "a"; readonly x: i32 }
  | { readonly tag: "b"; readonly y: i32 };

type DupTag =
  | { readonly tag: "dup"; readonly x: i32 }
  | { readonly tag: "dup"; readonly y: i32 };

type Ambiguous =
  | { readonly type: "a"; readonly tag: "x"; readonly v: i32 }
  | { readonly type: "b"; readonly tag: "y"; readonly w: i32 };

type UnionType =
  | { readonly type: "a"; readonly x: i32 }
  | { readonly type: "b"; readonly x: i32 };

type UnionTag =
  | { readonly tag: "a"; readonly x: i32 }
  | { readonly tag: "b"; readonly x: i32 };

export function useBad(
  _a: NonReadonly,
  _b: NonStrLit,
  _c: DisjointNames,
  _d: DupTag,
  _e: Ambiguous,
): void {
  "use rt";
}

export function mismatchDisc(u: UnionType): UnionTag {
  "use rt";
  return u;
}
`,
      "utf8",
    );

    const chk = checkFile(badFile);
    const e4002 = chk.diagnostics.filter((d) => d.code === "E4002");
    expect(e4002.length).toBeGreaterThanOrEqual(5);
    expect(chk.diagnostics.some((d) => d.code === "TS2322")).toBe(true);
    expect(
      e4002.some((d) => d.message.includes("Duplicate tagged union discriminant 'tag' value 'dup'")),
    ).toBe(true);
    expect(
      e4002.some(
        (d) =>
          d.message.includes("Ambiguous tagged union discriminants") &&
          d.message.includes("'tag'") &&
          d.message.includes("'type'"),
      ),
    ).toBe(true);

    // Also verify gendesc / t.forAll rejects ambiguous competing discriminants cleanly in native position
    const badForAll = join(dir, "bad_forall.ts");
    writeFileSync(
      badForAll,
      `
import { test, type Vec, type i32 } from "@kw4r3n/triad-core";

type Ambiguous =
  | { readonly type: "a"; readonly kind: "x"; readonly v: i32 }
  | { readonly type: "b"; readonly kind: "y"; readonly w: i32 };

test("ambiguous forAll rejected", (t) => {
  t.forAll((_v: Vec<Ambiguous>) => true);
});
`,
      "utf8",
    );
    const forAllBadChk = checkFile(badForAll);
    expect(
      forAllBadChk.diagnostics.some(
        (d) =>
          d.code === "E6004" &&
          d.message.includes("ambiguous tagged union discriminants") &&
          d.message.includes("'kind'") &&
          d.message.includes("'type'"),
      ),
    ).toBe(true);
  }, 30_000);
});
