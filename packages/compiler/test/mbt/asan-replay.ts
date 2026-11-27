// Suite 5: Standalone ASan + UBSan + LSan Pure C Core Replay of Seeded MBT Traces (no -fwrapv)
// Reuses the Pool and Arena reference models (`makePoolModel`, `makeArenaModel`) directly to emit
// exact C assertions, and drives seeded random interleaved Nested OwnedStruct + Vec + trap-unwind ops.
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import type { TrapCode } from "@triad/core";
import { cFnName, emitCCoreBundle } from "../../src/index.ts";
import { createPrng, type StateMachineModel } from "../mbt.ts";
import { makeArenaModel, type ArenaBufStruct, type ElemKind } from "./arena.ts";
import type { CompiledMbtFixtures } from "./fixtures.ts";
import { makePoolModel, type PoolHandleStruct } from "./pool.ts";

const ASAN_CFLAGS = [
  "-std=gnu11",
  "-O1",
  "-fsanitize=address,undefined",
  "-fno-sanitize-recover=all",
  "-fno-omit-frame-pointer",
  "-Wall",
  "-Wextra",
  "-Werror",
];

function trapCodeNum(code: TrapCode): number {
  return Number(code.slice(1));
}

function assertModelInvariants<S>(model: StateMachineModel<S, unknown, unknown>, state: S): void {
  for (const inv of model.invariants) {
    if (!inv.check(state)) {
      throw new Error(`ASan replay model '${model.name}' violated invariant '${inv.name}'`);
    }
  }
}

function cElemLiteral(kind: ElemKind, v: number | bigint): string {
  if (kind === "u8") return `((uint8_t)${v}u)`;
  if (kind === "i32") return `${v}`;
  const big = BigInt(v);
  if (big === -9223372036854775808n) return "INT64_MIN";
  return big < 0n ? `(-INT64_C(${-big}))` : `INT64_C(${big})`;
}

function cVecElemsAssert(expr: string, expected: readonly number[]): string {
  if (expected.length === 0) return `${expr}.len == 0u`;
  return `${expr}.len == ${expected.length}u && ${expected.map((v, i) => `${expr}.data[${i}u] == ${v}`).join(" && ")}`;
}

export function registerAsanReplaySuite(getFixtures: () => CompiledMbtFixtures): void {
  describe("Suite 5: Standalone ASan/UBSan/LSan pure C core replay of MBT traces", () => {
    test("replays seeded Pool, Arena (mixed alignment + zero-len), and Nested OwnedStruct/Vec trap-unwind traces under ASan+UBSan+LSan with zero UB and zero leaks", () => {
      const fixtures = getFixtures();
      const bundle = emitCCoreBundle(fixtures.ir);
      const reg = bundle.registry;
      const fnByName = new Map(fixtures.ir.fns.map((f) => [f.name, f]));

      const poolTy = reg.cValType(fnByName.get("makePool")!.ret);
      const poolDrop = reg.dropFnName(fnByName.get("makePool")!.ret)!;
      const optHandleTy = reg.cValType(fnByName.get("poolInsertStrict")!.ret);
      const handleTy = reg.cValType(fnByName.get("poolGetStrict")!.params[1]!.ty);
      const arenaDrop = reg.dropFnName(fnByName.get("makeArena")!.ret)!;
      const optBufU8 = reg.cValType(fnByName.get("arenaAllocU8")!.ret);
      const optBufI32 = reg.cValType(fnByName.get("arenaAllocI32")!.ret);
      const optBufI64 = reg.cValType(fnByName.get("arenaAllocI64")!.ret);
      const outerTy = reg.cValType(fnByName.get("makeOuter")!.ret);
      const outerDrop = reg.dropFnName(fnByName.get("makeOuter")!.ret)!;
      const innerTy = reg.cValType(fnByName.get("makeInner")!.ret);
      const innerDrop = reg.dropFnName(fnByName.get("makeInner")!.ret)!;
      const vecTy = reg.cValType(fnByName.get("makeFilledVec")!.ret);
      const vecDrop = reg.dropFnName(fnByName.get("makeFilledVec")!.ret)!;

      const cLines: string[] = [
        "int main(void) {",
        "  /* --- 1. Seeded Pool<i32> MBT replay driven by makePoolModel (4 seeds x 50 steps) --- */",
      ];

      const poolWitnesses = {
        full: 0,
        t011: 0,
        crossPoolT011: 0,
        abaReuse: 0,
        recreate: 0,
        hasTrue: 0,
        hasFalse: 0,
        getOk: 0,
        setOk: 0,
        removeOk: 0,
      };
      const poolModel = makePoolModel(3, "random");
      for (let seedIdx = 0; seedIdx < 4; seedIdx++) {
        const rng = createPrng(6101 + seedIdx);
        let state = poolModel.init();
        assertModelInvariants(poolModel, state);
        const stepLines: string[] = [];

        for (let step = 0; step < 50; step++) {
          // Pure C ownership forbids using a dropped Pool (only recreate is legal while dropped).
          // Filter managed duplicates of insert/get (has/set/remove already emit once with alternating via).
          const legal = poolModel.actions(state).filter((a) => {
            if (a.op === "recreate") return !state.pools[a.pool].alive;
            if (!state.pools[a.pool].alive) return false;
            if ((a.op === "insert" || a.op === "get") && a.via === "managed") return false;
            return true;
          });
          // Give insert a steady weight so pools reach full capacity and cycle through ABA reuse reliably.
          const inserts = legal.filter((a) => a.op === "insert");
          const act =
            inserts.length > 0 && rng() < 0.35
              ? inserts[Math.floor(rng() * inserts.length)]!
              : legal[Math.floor(rng() * legal.length)]!;

          const tokIdBefore = state.nextTokenId;
          const { next, outcome } = poolModel.step(state, act);
          assertModelInvariants(poolModel, next);

          const pExpr = act.pool === 0 ? "p0" : "p1";
          const expectedAllocs = (next.pools[0].alive ? 1 : 0) + (next.pools[1].alive ? 1 : 0);

          if (act.op === "dispose") {
            stepLines.push(`    ${poolDrop}(&ctx, &${pExpr}); assert(ctx.trap_code == 0 && ctx.live_allocs == ${expectedAllocs});`);
          } else if (act.op === "recreate") {
            poolWitnesses.recreate++;
            stepLines.push(`    ${pExpr} = ${cFnName("makePool")}(&ctx, 0u, 3u); assert(ctx.trap_code == 0 && ctx.live_allocs == ${expectedAllocs});`);
          } else if (act.op === "insert") {
            if (outcome.kind !== "ok") {
              throw new Error(`unexpected trap ${outcome.code} on live Pool insert in ASan replay`);
            }
            if (outcome.value === undefined) {
              poolWitnesses.full++;
              stepLines.push(`    { ${optHandleTy} r = ${cFnName("poolInsertStrict")}(&ctx, &${pExpr}, ${act.val}); assert(ctx.trap_code == 0 && !r.some); }`);
            } else {
              const h = outcome.value as PoolHandleStruct;
              if (h.gen > 1) poolWitnesses.abaReuse++;
              stepLines.push(
                `    { ${optHandleTy} r = ${cFnName("poolInsertStrict")}(&ctx, &${pExpr}, ${act.val}); assert(ctx.trap_code == 0 && r.some && r.val.pool_id == ${h.poolId}u && r.val.index == ${h.index}u && r.val.gen == ${h.gen}u); hs[${tokIdBefore}] = r.val; }`,
              );
            }
          } else if (act.op === "has") {
            if (outcome.kind !== "ok") {
              throw new Error(`unexpected trap ${outcome.code} on live Pool has in ASan replay`);
            }
            if (outcome.value === true) poolWitnesses.hasTrue++;
            else poolWitnesses.hasFalse++;
            const want = outcome.value === true ? "true" : "false";
            stepLines.push(`    assert(${cFnName("poolHasStrict")}(&ctx, &${pExpr}, hs[${act.tok}]) == ${want} && ctx.trap_code == 0);`);
          } else if (act.op === "get") {
            if (outcome.kind === "ok") {
              poolWitnesses.getOk++;
              stepLines.push(`    assert(${cFnName("poolGetStrict")}(&ctx, &${pExpr}, hs[${act.tok}]) == ${outcome.value} && ctx.trap_code == 0);`);
            } else {
              poolWitnesses.t011++;
              const tok = state.tokens.find((t) => t.id === act.tok);
              if (tok && tok.poolIdx !== act.pool) poolWitnesses.crossPoolT011++;
              stepLines.push(`    (void)${cFnName("poolGetStrict")}(&ctx, &${pExpr}, hs[${act.tok}]); assert(ctx.trap_code == ${trapCodeNum(outcome.code)}); triad_clear_trap(&ctx);`);
            }
          } else if (act.op === "set") {
            if (outcome.kind === "ok") {
              poolWitnesses.setOk++;
              stepLines.push(`    ${cFnName("poolSetStrict")}(&ctx, &${pExpr}, hs[${act.tok}], ${act.val}); assert(ctx.trap_code == 0);`);
            } else {
              poolWitnesses.t011++;
              const tok = state.tokens.find((t) => t.id === act.tok);
              if (tok && tok.poolIdx !== act.pool) poolWitnesses.crossPoolT011++;
              stepLines.push(`    ${cFnName("poolSetStrict")}(&ctx, &${pExpr}, hs[${act.tok}], ${act.val}); assert(ctx.trap_code == ${trapCodeNum(outcome.code)}); triad_clear_trap(&ctx);`);
            }
          } else if (act.op === "remove") {
            if (outcome.kind === "ok") {
              poolWitnesses.removeOk++;
              stepLines.push(`    assert(${cFnName("poolRemoveStrict")}(&ctx, &${pExpr}, hs[${act.tok}]) == ${outcome.value} && ctx.trap_code == 0);`);
            } else {
              poolWitnesses.t011++;
              const tok = state.tokens.find((t) => t.id === act.tok);
              if (tok && tok.poolIdx !== act.pool) poolWitnesses.crossPoolT011++;
              stepLines.push(`    (void)${cFnName("poolRemoveStrict")}(&ctx, &${pExpr}, hs[${act.tok}]); assert(ctx.trap_code == ${trapCodeNum(outcome.code)}); triad_clear_trap(&ctx);`);
            }
          } else {
            const _exhaustive: never = act;
            throw new Error(`unhandled PoolAction: ${String(_exhaustive)}`);
          }
          state = next;
        }

        cLines.push(
          "  {",
          "    TriadCtx ctx;",
          "    triad_ctx_init(&ctx);",
          `    ${poolTy} p0 = ${cFnName("makePool")}(&ctx, 0u, 3u); assert(ctx.trap_code == 0);`,
          `    ${poolTy} p1 = ${cFnName("makePool")}(&ctx, 0u, 3u); assert(ctx.trap_code == 0);`,
          `    ${handleTy} hs[${Math.max(1, state.nextTokenId)}]; (void)hs;`,
          ...stepLines,
          ...(state.pools[0].alive ? [`    ${poolDrop}(&ctx, &p0);`] : []),
          ...(state.pools[1].alive ? [`    ${poolDrop}(&ctx, &p1);`] : []),
          "    assert(ctx.live_allocs == 0);",
          "  }",
        );
      }

      cLines.push(
        "",
        "  /* --- 2. Seeded Arena MBT replay driven by makeArenaModel (4 seeds x 50 steps) --- */",
      );

      const arenaWitnesses = {
        allocU8: 0,
        allocI32: 0,
        allocI64: 0,
        outOfSpace: 0,
        t012: 0,
        t002: 0,
        zeroLen: 0,
        readOk: 0,
        writeOk: 0,
        reset: 0,
        recreate: 0,
      };
      const arenaModel = makeArenaModel(27, "random");
      for (let seedIdx = 0; seedIdx < 4; seedIdx++) {
        const rng = createPrng(6201 + seedIdx);
        let state = arenaModel.init();
        assertModelInvariants(arenaModel, state);
        const stepLines: string[] = [];

        for (let step = 0; step < 50; step++) {
          const legal = arenaModel.actions(state).filter((a) =>
            a.op === "recreate" ? !state.arenas[a.arena].alive : state.arenas[a.arena].alive,
          );
          const allocs = legal.filter((a) => a.op === "alloc");
          const act =
            allocs.length > 0 && rng() < 0.45
              ? allocs[Math.floor(rng() * allocs.length)]!
              : legal[Math.floor(rng() * legal.length)]!;

          const bufIdBefore = state.nextBufId;
          const { next, outcome } = arenaModel.step(state, act);
          assertModelInvariants(arenaModel, next);

          const aExpr = act.arena === 0 ? "a0" : "a1";
          const expectedAllocs = (next.arenas[0].alive ? 1 : 0) + (next.arenas[1].alive ? 1 : 0);

          if (act.op === "dispose") {
            stepLines.push(`    ${arenaDrop}(&ctx, &${aExpr}); assert(ctx.trap_code == 0 && ctx.live_allocs == ${expectedAllocs});`);
          } else if (act.op === "recreate") {
            arenaWitnesses.recreate++;
            stepLines.push(`    ${aExpr} = ${cFnName("makeArena")}(&ctx, 0u, 27u); assert(ctx.trap_code == 0 && ctx.live_allocs == ${expectedAllocs});`);
          } else if (act.op === "reset") {
            arenaWitnesses.reset++;
            stepLines.push(`    ${cFnName("arenaResetStrict")}(&ctx, &${aExpr}); assert(ctx.trap_code == 0);`);
          } else if (act.op === "alloc") {
            const allocFn =
              act.kind === "u8"
                ? cFnName("arenaAllocU8")
                : act.kind === "i32"
                  ? cFnName("arenaAllocI32")
                  : cFnName("arenaAllocI64");
            const optT = act.kind === "u8" ? optBufU8 : act.kind === "i32" ? optBufI32 : optBufI64;
            const initExpr = cElemLiteral(act.kind, act.init);
            if (outcome.kind !== "ok") {
              throw new Error(`unexpected trap ${outcome.code} on live Arena alloc in ASan replay`);
            }
            if (outcome.value === undefined) {
              arenaWitnesses.outOfSpace++;
              stepLines.push(`    { ${optT} r = ${allocFn}(&ctx, &${aExpr}, ${act.len}u, ${initExpr}); assert(ctx.trap_code == 0 && !r.some); }`);
            } else {
              if (act.kind === "u8") arenaWitnesses.allocU8++;
              else if (act.kind === "i32") arenaWitnesses.allocI32++;
              else arenaWitnesses.allocI64++;
              if (act.len === 0) arenaWitnesses.zeroLen++;
              const v = outcome.value as ArenaBufStruct;
              stepLines.push(
                `    { ${optT} r = ${allocFn}(&ctx, &${aExpr}, ${act.len}u, ${initExpr}); assert(ctx.trap_code == 0 && r.some && r.val.arena_id == ${v.arenaId}u && r.val.offset == ${v.offset}u && r.val.len == ${v.length}u && r.val.gen == ${v.gen}u); bs[${bufIdBefore}] = r.val; }`,
              );
            }
          } else if (act.op === "read" || act.op === "write") {
            const b = state.bufs.find((x) => x.id === act.bufId)!;
            const readFn =
              b.kind === "u8"
                ? cFnName("arenaReadU8")
                : b.kind === "i32"
                  ? cFnName("arenaReadI32")
                  : cFnName("arenaReadI64");
            const writeFn =
              b.kind === "u8"
                ? cFnName("arenaWriteU8")
                : b.kind === "i32"
                  ? cFnName("arenaWriteI32")
                  : cFnName("arenaWriteI64");
            if (act.op === "read") {
              if (outcome.kind === "trap") {
                if (outcome.code === "T012") arenaWitnesses.t012++;
                if (outcome.code === "T002") arenaWitnesses.t002++;
                stepLines.push(`    (void)${readFn}(&ctx, &${aExpr}, bs[${act.bufId}], ${act.idx}u); assert(ctx.trap_code == ${trapCodeNum(outcome.code)}); triad_clear_trap(&ctx);`);
              } else {
                arenaWitnesses.readOk++;
                const wantExpr = cElemLiteral(b.kind, outcome.value as number | bigint);
                stepLines.push(`    assert(${readFn}(&ctx, &${aExpr}, bs[${act.bufId}], ${act.idx}u) == ${wantExpr} && ctx.trap_code == 0);`);
              }
            } else {
              const valExpr = cElemLiteral(b.kind, act.val);
              if (outcome.kind === "trap") {
                if (outcome.code === "T012") arenaWitnesses.t012++;
                if (outcome.code === "T002") arenaWitnesses.t002++;
                stepLines.push(`    ${writeFn}(&ctx, &${aExpr}, bs[${act.bufId}], ${act.idx}u, ${valExpr}); assert(ctx.trap_code == ${trapCodeNum(outcome.code)}); triad_clear_trap(&ctx);`);
              } else {
                arenaWitnesses.writeOk++;
                stepLines.push(`    ${writeFn}(&ctx, &${aExpr}, bs[${act.bufId}], ${act.idx}u, ${valExpr}); assert(ctx.trap_code == 0);`);
              }
            }
          } else {
            const _exhaustive: never = act;
            throw new Error(`unhandled ArenaAction: ${String(_exhaustive)}`);
          }
          state = next;
        }

        cLines.push(
          "  {",
          "    TriadCtx ctx;",
          "    triad_ctx_init(&ctx);",
          `    triad_arena a0 = ${cFnName("makeArena")}(&ctx, 0u, 27u); assert(ctx.trap_code == 0);`,
          `    triad_arena a1 = ${cFnName("makeArena")}(&ctx, 0u, 27u); assert(ctx.trap_code == 0);`,
          `    triad_arenabuf bs[${Math.max(1, state.nextBufId)}]; (void)bs;`,
          ...stepLines,
          ...(state.arenas[0].alive ? [`    ${arenaDrop}(&ctx, &a0);`] : []),
          ...(state.arenas[1].alive ? [`    ${arenaDrop}(&ctx, &a1);`] : []),
          "    assert(ctx.live_allocs == 0);",
          "  }",
        );
      }

      cLines.push(
        "",
        "  /* --- 3. Seeded Nested OwnedStruct + Vec realloc + overwrite + trap-unwinding Drop (4 seeds x 35 steps) --- */",
      );

      const nestedWitnesses = {
        mutInnerPush: 0,
        leafRealloc: 0,
        overwriteMid: 0,
        overwriteLeafWithSpare: 0,
        mutVecClearAndTrap: 0,
        outerTrapUnwindTrue: 0,
        outerTrapUnwindFalse: 0,
        mutVecPushSpare: 0,
        consumeVecSum: 0,
        recreateSpare: 0,
        dropAndRecreateOuter: 0,
      };

      for (let seedIdx = 0; seedIdx < 4; seedIdx++) {
        const rng = createPrng(6301 + seedIdx);
        let leaf: number[] = [11, 11];
        let leafCap = 4;
        let midN = 11;
        let spareAlive = true;
        let spare: number[] = [10, 10];
        let spareCap = 4;
        const liveAllocs = () => 1 + (spareAlive ? 1 : 0);

        cLines.push(
          "  {",
          "    TriadCtx ctx;",
          "    triad_ctx_init(&ctx);",
          `    ${outerTy} o = ${cFnName("makeOuter")}(&ctx, 0u, 11); assert(ctx.trap_code == 0 && ctx.live_allocs == 1);`,
          `    ${vecTy} spare = ${cFnName("makeFilledVec")}(&ctx, 0u, 2u, 10); assert(ctx.trap_code == 0 && ctx.live_allocs == 2);`,
        );

        for (let step = 0; step < 35; step++) {
          const ops = [
            "mutInnerPushBurst",
            "overwriteMid",
            "mutVecClearAndTrap",
            "outerTrapUnwindTrue",
            "outerTrapUnwindFalse",
            "dropAndRecreateOuter",
            ...(spareAlive
              ? (["overwriteLeafWithSpare", "mutVecPushSpare", "consumeVecSum"] as const)
              : (["recreateSpare"] as const)),
          ] as const;
          const op = ops[Math.floor(rng() * ops.length)]!;

          switch (op) {
            case "mutInnerPushBurst": {
              const burst = 1 + Math.floor(rng() * 5);
              let reallocated = false;
              for (let k = 0; k < burst; k++) {
                const v = Math.floor(rng() * 400) - 200;
                if (leaf.length >= leafCap) {
                  leafCap *= 2;
                  reallocated = true;
                  nestedWitnesses.leafRealloc++;
                }
                leaf.push(v);
                midN = (midN + v) | 0;
                nestedWitnesses.mutInnerPush++;
                cLines.push(
                  `    assert(${cFnName("mutInnerPush")}(&ctx, &o.f_mid, ${v}) == ${leaf.length}u && o.f_mid.f_leaf.cap == ${leafCap}u && o.f_mid.f_leaf.data[${leaf.length - 1}u] == ${v} && o.f_mid.f_n == ${midN} && ctx.trap_code == 0 && ctx.live_allocs == ${liveAllocs()});`,
                );
              }
              if (reallocated) {
                // Verify realloc preserved every prior element intact!
                cLines.push(`    assert(${cVecElemsAssert("o.f_mid.f_leaf", leaf)});`);
              }
              break;
            }
            case "overwriteMid": {
              const v = Math.floor(rng() * 400) - 200;
              leaf = [v];
              leafCap = 4;
              midN = v;
              nestedWitnesses.overwriteMid++;
              cLines.push(
                `    { ${innerTy} fresh = ${cFnName("makeInner")}(&ctx, 0u, ${v}); assert(ctx.trap_code == 0); ${innerDrop}(&ctx, &o.f_mid); o.f_mid = fresh; assert(o.f_mid.f_n == ${v} && o.f_mid.f_leaf.len == 1u && o.f_mid.f_leaf.cap == 4u && o.f_mid.f_leaf.data[0] == ${v} && ctx.live_allocs == ${liveAllocs()}); }`,
              );
              break;
            }
            case "overwriteLeafWithSpare": {
              leaf = [...spare];
              leafCap = spareCap;
              spare = [];
              spareCap = 0;
              spareAlive = false;
              nestedWitnesses.overwriteLeafWithSpare++;
              cLines.push(
                `    { ${vecDrop}(&ctx, &o.f_mid.f_leaf); o.f_mid.f_leaf = spare; spare = (${vecTy}){0}; assert(${cVecElemsAssert("o.f_mid.f_leaf", leaf)} && o.f_mid.f_leaf.cap == ${leafCap}u && o.f_mid.f_n == ${midN} && ctx.live_allocs == ${liveAllocs()}); }`,
              );
              break;
            }
            case "mutVecClearAndTrap": {
              leaf = [];
              nestedWitnesses.mutVecClearAndTrap++;
              cLines.push(
                `    ${cFnName("mutVecClearAndTrap")}(&ctx, &o.f_mid.f_leaf); assert(ctx.trap_code == 6 && o.f_mid.f_leaf.len == 0u && o.f_mid.f_leaf.cap == ${leafCap}u && ctx.live_allocs == ${liveAllocs()}); triad_clear_trap(&ctx);`,
              );
              break;
            }
            case "outerTrapUnwindTrue": {
              nestedWitnesses.outerTrapUnwindTrue++;
              cLines.push(
                `    (void)${cFnName("outerTrapUnwind")}(&ctx, 0u, true); assert(ctx.trap_code == 6 && ctx.live_allocs == ${liveAllocs()}); triad_clear_trap(&ctx);`,
              );
              break;
            }
            case "outerTrapUnwindFalse": {
              nestedWitnesses.outerTrapUnwindFalse++;
              cLines.push(
                `    assert(${cFnName("outerTrapUnwind")}(&ctx, 0u, false) == 8 && ctx.trap_code == 0 && ctx.live_allocs == ${liveAllocs()});`,
              );
              break;
            }
            case "mutVecPushSpare": {
              const v = Math.floor(rng() * 400) - 200;
              if (spare.length >= spareCap) spareCap *= 2;
              spare.push(v);
              nestedWitnesses.mutVecPushSpare++;
              cLines.push(
                `    assert(${cFnName("mutVecPush")}(&ctx, &spare, ${v}) == ${spare.length}u && spare.cap == ${spareCap}u && spare.data[0] == ${spare[0]} && spare.data[${spare.length - 1}u] == ${v} && ctx.trap_code == 0 && ctx.live_allocs == ${liveAllocs()});`,
              );
              break;
            }
            case "consumeVecSum": {
              const sum = spare.reduce((acc, x) => (acc + x) | 0, 0);
              spare = [];
              spareCap = 0;
              spareAlive = false;
              nestedWitnesses.consumeVecSum++;
              cLines.push(
                `    assert(${cFnName("consumeVecSum")}(&ctx, spare) == ${sum} && ctx.trap_code == 0); spare = (${vecTy}){0}; assert(ctx.live_allocs == ${liveAllocs()});`,
              );
              break;
            }
            case "recreateSpare": {
              const len = 1 + Math.floor(rng() * 4);
              const v = Math.floor(rng() * 200) - 100;
              spare = Array.from({ length: len }, () => v);
              spareCap = Math.max(4, len);
              spareAlive = true;
              nestedWitnesses.recreateSpare++;
              cLines.push(
                `    spare = ${cFnName("makeFilledVec")}(&ctx, 0u, ${len}u, ${v}); assert(ctx.trap_code == 0 && spare.cap == ${spareCap}u && ctx.live_allocs == ${liveAllocs()});`,
              );
              break;
            }
            case "dropAndRecreateOuter": {
              const v = Math.floor(rng() * 200) - 100;
              leaf = [v, v];
              leafCap = 4;
              midN = v;
              nestedWitnesses.dropAndRecreateOuter++;
              cLines.push(
                `    ${outerDrop}(&ctx, &o); assert(ctx.live_allocs == ${spareAlive ? 1 : 0}); o = ${cFnName("makeOuter")}(&ctx, 0u, ${v}); assert(ctx.trap_code == 0 && ctx.live_allocs == ${liveAllocs()});`,
              );
              break;
            }
          }
        }

        cLines.push(
          `    ${outerDrop}(&ctx, &o);`,
          ...(spareAlive ? [`    ${vecDrop}(&ctx, &spare);`] : []),
          "    assert(ctx.live_allocs == 0);",
          "  }",
        );
      }

      cLines.push('  puts("ASAN_MBT_OK");', "  return 0;", "}");

      // Prove every key C replay branch was actually generated and executed!
      expect(poolWitnesses.full).toBeGreaterThan(0);
      expect(poolWitnesses.t011).toBeGreaterThan(0);
      expect(poolWitnesses.crossPoolT011).toBeGreaterThan(0);
      expect(poolWitnesses.abaReuse).toBeGreaterThan(0);
      expect(poolWitnesses.recreate).toBeGreaterThan(0);
      expect(poolWitnesses.hasTrue).toBeGreaterThan(0);
      expect(poolWitnesses.hasFalse).toBeGreaterThan(0);
      expect(poolWitnesses.getOk).toBeGreaterThan(0);
      expect(poolWitnesses.setOk).toBeGreaterThan(0);
      expect(poolWitnesses.removeOk).toBeGreaterThan(0);
      expect(arenaWitnesses.allocU8).toBeGreaterThan(0);
      expect(arenaWitnesses.allocI32).toBeGreaterThan(0);
      expect(arenaWitnesses.allocI64).toBeGreaterThan(0);
      expect(arenaWitnesses.outOfSpace).toBeGreaterThan(0);
      expect(arenaWitnesses.t012).toBeGreaterThan(0);
      expect(arenaWitnesses.t002).toBeGreaterThan(0);
      expect(arenaWitnesses.zeroLen).toBeGreaterThan(0);
      expect(arenaWitnesses.readOk).toBeGreaterThan(0);
      expect(arenaWitnesses.writeOk).toBeGreaterThan(0);
      expect(arenaWitnesses.reset).toBeGreaterThan(0);
      expect(arenaWitnesses.recreate).toBeGreaterThan(0);
      expect(nestedWitnesses.mutInnerPush).toBeGreaterThan(0);
      expect(nestedWitnesses.leafRealloc).toBeGreaterThan(0);
      expect(nestedWitnesses.overwriteMid).toBeGreaterThan(0);
      expect(nestedWitnesses.overwriteLeafWithSpare).toBeGreaterThan(0);
      expect(nestedWitnesses.mutVecClearAndTrap).toBeGreaterThan(0);
      expect(nestedWitnesses.outerTrapUnwindTrue).toBeGreaterThan(0);
      expect(nestedWitnesses.outerTrapUnwindFalse).toBeGreaterThan(0);
      expect(nestedWitnesses.mutVecPushSpare).toBeGreaterThan(0);
      expect(nestedWitnesses.consumeVecSum).toBeGreaterThan(0);
      expect(nestedWitnesses.recreateSpare).toBeGreaterThan(0);
      expect(nestedWitnesses.dropAndRecreateOuter).toBeGreaterThan(0);

      const cPath = join(fixtures.dir, "mbt_asan_replay.c");
      const binPath = join(fixtures.dir, "mbt_asan_replay.bin");
      writeFileSync(cPath, `${bundle.code}\n\n#include <stdio.h>\n#include <assert.h>\n\n${cLines.join("\n")}\n`);

      const cc = process.env.CC || "cc";
      try {
        execFileSync(cc, [...ASAN_CFLAGS, cPath, "-o", binPath, "-lm"], {
          stdio: ["ignore", "pipe", "pipe"],
        });
      } catch (e: unknown) {
        const err = e as { stderr?: Buffer; message?: string };
        throw new Error(
          `ASan/UBSan C compile failed (${cc}):\n${err.stderr?.toString() ?? err.message}\n--- source saved at ${cPath} ---`,
        );
      }
      let stdout: string;
      try {
        stdout = execFileSync(binPath, [], {
          encoding: "utf8",
          env: {
            ...process.env,
            ASAN_OPTIONS: "detect_leaks=1:abort_on_error=1",
            UBSAN_OPTIONS: "print_stacktrace=1:halt_on_error=1",
          },
          stdio: ["ignore", "pipe", "pipe"],
        });
      } catch (e: unknown) {
        const err = e as { stdout?: string; stderr?: string; message?: string };
        throw new Error(
          `ASan/UBSan replay binary failed (${cc}):\nstdout:\n${err.stdout ?? ""}\nstderr:\n${err.stderr ?? err.message}`,
        );
      }
      expect(stdout.trim()).toBe("ASAN_MBT_OK");
    });
  });
}
