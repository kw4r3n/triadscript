// Suite 5: Standalone ASan + UBSan + LSan Pure C Core Replay of Seeded MBT Traces (no -fwrapv)
// Reuses the Pool, Arena, and Nested reference models (`makePoolModel`, `makeArenaModel`, `makeNestedModel`)
// directly to emit exact C assertions calling compiled TriadScript functions under ASan+UBSan+LSan.
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { TrapCode } from "@triad/core";
import { cFnName, emitCCoreBundle } from "../../src/index.ts";
import { createPrng, type StateMachineModel } from "../mbt.ts";
import { makeArenaModel, type ArenaBufStruct, type ElemKind } from "./arena.ts";
import type { CompiledMbtFixtures, VitestApi } from "./fixtures.ts";
import { makeNestedModel, type NestedAction } from "./nested-lifecycle.ts";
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

export function registerAsanReplaySuite(getFixtures: () => CompiledMbtFixtures, vt: VitestApi): void {
  const { describe, expect, test } = vt;
  describe("Suite 5: Standalone ASan/UBSan/LSan pure C core replay of MBT traces", () => {
    test("replays seeded Pool (cap=0 & cap=3), Arena (cap=0 & cap=27), and Nested OwnedStruct/ReadonlyBox/Vec trap-unwind traces under ASan+UBSan+LSan with zero UB and zero leaks", () => {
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
      const rbTy = reg.cValType(fnByName.get("makeReadonlyBox")!.ret);
      const rbDrop = reg.dropFnName(fnByName.get("makeReadonlyBox")!.ret)!;
      const vecTy = reg.cValType(fnByName.get("makeFilledVec")!.ret);
      const vecDrop = reg.dropFnName(fnByName.get("makeFilledVec")!.ret)!;
      const optI32Ty = reg.cValType(fnByName.get("mutVecPop")!.ret);
      const resVecNoneTy = reg.cValType(fnByName.get("takeResultVec")!.params[0]!.ty);
      const optVecTy = reg.cValType(fnByName.get("takeOptionVec")!.params[0]!.ty);
      const resVecEmptyTy = reg.cValType(fnByName.get("makeResultVec")!.ret);

      const cLines: string[] = [
        "int main(void) {",
        "  /* --- 1. Seeded Pool<i32> MBT replay driven by makePoolModel (cap=0 + cap=3) --- */",
      ];

      const poolWitnesses = {
        full: 0,
        t011: 0,
        abaStaleT011: 0,
        oldPoolOccupiedT011: 0,
        crossPoolT011: 0,
        abaReuse: 0,
        recreate: 0,
        hasTrue: 0,
        hasFalse: 0,
        getOk: 0,
        setOk: 0,
        removeOk: 0,
        cap0Full: 0,
        cap0T011: 0,
        cap0HasFalse: 0,
        cap0Recreate: 0,
      };

      const recordPoolT011 = (
        state: ReturnType<ReturnType<typeof makePoolModel>["init"]>,
        poolIdx: 0 | 1,
        tokId: number,
        isCap0: boolean,
      ): void => {
        if (isCap0) {
          poolWitnesses.cap0T011++;
          return;
        }
        poolWitnesses.t011++;
        const tok = state.tokens.find((t) => t.id === tokId);
        if (!tok) return;
        if (tok.poolIdx !== poolIdx) {
          poolWitnesses.crossPoolT011++;
          return;
        }
        const pm = state.pools[poolIdx];
        const liveOcc = state.tokens.find(
          (t) => t.poolIdx === poolIdx && t.poolId === pm.poolId && t.alive && t.index === tok.index,
        );
        if (liveOcc) {
          if (tok.poolId === pm.poolId && liveOcc.gen > tok.gen) poolWitnesses.abaStaleT011++;
          else if (tok.poolId !== pm.poolId) poolWitnesses.oldPoolOccupiedT011++;
        }
      };

      const emitPoolReplay = (cap: number, seeds: readonly number[], steps: number, isCap0: boolean): void => {
        const poolModel = makePoolModel(cap, "random");
        for (const seed of seeds) {
          const rng = createPrng(seed);
          let state = poolModel.init();
          assertModelInvariants(poolModel, state);
          const stepLines: string[] = [];

          for (let step = 0; step < steps; step++) {
            const legal = poolModel.actions(state).filter((a) => {
              if (a.op === "recreate") return !state.pools[a.pool].alive;
              if (!state.pools[a.pool].alive) return false;
              if ((a.op === "insert" || a.op === "get") && a.via === "managed") return false;
              if (cap === 0 && a.pool === 0 && (a.op === "has" || a.op === "set" || a.op === "remove") && a.via === "managed") {
                return false;
              }
              return true;
            });
            const inserts = legal.filter((a) => a.op === "insert");
            const act =
              inserts.length > 0 && rng() < 0.35
                ? inserts[Math.floor(rng() * inserts.length)]!
                : legal[Math.floor(rng() * legal.length)]!;

            const { next, outcome } = poolModel.step(state, act);
            assertModelInvariants(poolModel, next);

            const pExpr = act.pool === 0 ? "p0" : "p1";
            const expectedAllocs = (next.pools[0].alive ? 1 : 0) + (next.pools[1].alive ? 1 : 0);

            if (act.op === "dispose") {
              stepLines.push(`    ${poolDrop}(&ctx, &${pExpr}); assert(ctx.trap_code == 0 && ctx.live_allocs == ${expectedAllocs});`);
            } else if (act.op === "recreate") {
              if (isCap0) poolWitnesses.cap0Recreate++;
              else poolWitnesses.recreate++;
              stepLines.push(`    ${pExpr} = ${cFnName("makePool")}(&ctx, 0u, ${cap}u); assert(ctx.trap_code == 0 && ctx.live_allocs == ${expectedAllocs});`);
            } else if (act.op === "insert") {
              if (outcome.kind !== "ok") {
                throw new Error(`unexpected trap ${outcome.code} on live Pool insert in ASan replay`);
              }
              if (outcome.value === undefined) {
                if (isCap0) poolWitnesses.cap0Full++;
                else poolWitnesses.full++;
                stepLines.push(`    { ${optHandleTy} r = ${cFnName("poolInsertStrict")}(&ctx, &${pExpr}, ${act.val}); assert(ctx.trap_code == 0 && !r.some); }`);
              } else {
                const h = outcome.value as PoolHandleStruct;
                if (h.gen > 1) poolWitnesses.abaReuse++;
                stepLines.push(
                  `    { ${optHandleTy} r = ${cFnName("poolInsertStrict")}(&ctx, &${pExpr}, ${act.val}); assert(ctx.trap_code == 0 && r.some && r.val.pool_id == ${h.poolId}u && r.val.index == ${h.index}u && r.val.gen == ${h.gen}u); hs[${act.tokId}] = r.val; }`,
                );
              }
            } else if (act.op === "has") {
              if (outcome.kind !== "ok") {
                throw new Error(`unexpected trap ${outcome.code} on live Pool has in ASan replay`);
              }
              if (outcome.value === true) poolWitnesses.hasTrue++;
              else if (isCap0) poolWitnesses.cap0HasFalse++;
              else poolWitnesses.hasFalse++;
              const want = outcome.value === true ? "true" : "false";
              stepLines.push(`    assert(${cFnName("poolHasStrict")}(&ctx, &${pExpr}, hs[${act.tok}]) == ${want} && ctx.trap_code == 0);`);
            } else if (act.op === "get") {
              if (outcome.kind === "ok") {
                poolWitnesses.getOk++;
                stepLines.push(`    assert(${cFnName("poolGetStrict")}(&ctx, &${pExpr}, hs[${act.tok}]) == ${outcome.value} && ctx.trap_code == 0);`);
              } else {
                recordPoolT011(state, act.pool, act.tok, isCap0);
                stepLines.push(`    (void)${cFnName("poolGetStrict")}(&ctx, &${pExpr}, hs[${act.tok}]); assert(ctx.trap_code == ${trapCodeNum(outcome.code)}); triad_clear_trap(&ctx);`);
              }
            } else if (act.op === "set") {
              if (outcome.kind === "ok") {
                poolWitnesses.setOk++;
                stepLines.push(`    ${cFnName("poolSetStrict")}(&ctx, &${pExpr}, hs[${act.tok}], ${act.val}); assert(ctx.trap_code == 0);`);
              } else {
                recordPoolT011(state, act.pool, act.tok, isCap0);
                stepLines.push(`    ${cFnName("poolSetStrict")}(&ctx, &${pExpr}, hs[${act.tok}], ${act.val}); assert(ctx.trap_code == ${trapCodeNum(outcome.code)}); triad_clear_trap(&ctx);`);
              }
            } else if (act.op === "remove") {
              if (outcome.kind === "ok") {
                poolWitnesses.removeOk++;
                stepLines.push(`    assert(${cFnName("poolRemoveStrict")}(&ctx, &${pExpr}, hs[${act.tok}]) == ${outcome.value} && ctx.trap_code == 0);`);
              } else {
                recordPoolT011(state, act.pool, act.tok, isCap0);
                stepLines.push(`    (void)${cFnName("poolRemoveStrict")}(&ctx, &${pExpr}, hs[${act.tok}]); assert(ctx.trap_code == ${trapCodeNum(outcome.code)}); triad_clear_trap(&ctx);`);
              }
            } else {
              const _exhaustive: never = act;
              throw new Error(`unhandled PoolAction: ${String(_exhaustive)}`);
            }

            // Per-step structural C struct assertions on len, cap, and free_top!
            const checks: string[] = [];
            for (const pIdx of [0, 1] as const) {
              const pm = next.pools[pIdx];
              if (!pm.alive) continue;
              const liveLen = next.tokens.filter(
                (t) => t.poolIdx === pIdx && t.poolId === pm.poolId && t.alive,
              ).length;
              const vn = pIdx === 0 ? "p0" : "p1";
              checks.push(`${vn}.len == ${liveLen}u && ${vn}.cap == ${cap}u && ${vn}.free_top == ${pm.freeStack.length}u`);
            }
            if (checks.length > 0) {
              stepLines.push(`    assert(${checks.join(" && ")});`);
            }
            state = next;
          }

          cLines.push(
            "  {",
            "    TriadCtx ctx;",
            "    triad_ctx_init(&ctx);",
            `    ${poolTy} p0 = ${cFnName("makePool")}(&ctx, 0u, ${cap}u); assert(ctx.trap_code == 0 && p0.len == 0u && p0.cap == ${cap}u);`,
            `    ${poolTy} p1 = ${cFnName("makePool")}(&ctx, 0u, ${cap}u); assert(ctx.trap_code == 0 && p1.len == 0u && p1.cap == ${cap}u);`,
            `    ${handleTy} hs[${Math.max(1, state.nextTokenId)}]; (void)hs;`,
            ...(cap === 0 ? [`    hs[0] = (${handleTy}){ p0.id, 0u, 1u };`] : []),
            ...stepLines,
            ...(state.pools[0].alive ? [`    ${poolDrop}(&ctx, &p0);`] : []),
            ...(state.pools[1].alive ? [`    ${poolDrop}(&ctx, &p1);`] : []),
            "    assert(ctx.live_allocs == 0);",
            "  }",
          );
        }
      };

      emitPoolReplay(0, [6091, 6092], 30, true);
      emitPoolReplay(3, [6101, 6102, 6103, 6104], 50, false);

      cLines.push(
        "",
        "  /* --- 2. Seeded Arena MBT replay driven by makeArenaModel (cap=0 + cap=27) --- */",
      );

      const arenaWitnesses = {
        allocU8: 0,
        allocI32: 0,
        allocI64: 0,
        outOfSpace: 0,
        t012: 0,
        t002: 0,
        zeroLen: 0,
        zeroLenAlignedPadding: 0,
        zeroLenAlignOverflow: 0,
        readOk: 0,
        writeOk: 0,
        nonZeroWriteOk: 0,
        oobWriteT002: 0,
        reset: 0,
        recreate: 0,
        cap0ZeroLen: 0,
        cap0OutOfSpace: 0,
        cap0T012: 0,
        cap0T002: 0,
        cap0Recreate: 0,
      };

      const emitArenaReplay = (cap: number, seeds: readonly number[], steps: number, isCap0: boolean): void => {
        const arenaModel = makeArenaModel(cap, "random");
        for (const seed of seeds) {
          const rng = createPrng(seed);
          let state = arenaModel.init();
          assertModelInvariants(arenaModel, state);
          const stepLines: string[] = [];

          for (let step = 0; step < steps; step++) {
            const legal = arenaModel.actions(state).filter((a) => {
              if (a.op === "recreate") return !state.arenas[a.arena].alive;
              if (!state.arenas[a.arena].alive) return false;
              if (a.op === "reset" && a.via === "managed") return false;
              return true;
            });
            const allocs = legal.filter((a) => a.op === "alloc");
            const act =
              cap > 0 && allocs.length > 0 && rng() < 0.45
                ? allocs[Math.floor(rng() * allocs.length)]!
                : legal[Math.floor(rng() * legal.length)]!;

            const { next, outcome } = arenaModel.step(state, act);
            assertModelInvariants(arenaModel, next);

            const aExpr = act.arena === 0 ? "a0" : "a1";
            const expectedAllocs = (next.arenas[0].alive ? 1 : 0) + (next.arenas[1].alive ? 1 : 0);

            if (act.op === "dispose") {
              stepLines.push(`    ${arenaDrop}(&ctx, &${aExpr}); assert(ctx.trap_code == 0 && ctx.live_allocs == ${expectedAllocs});`);
            } else if (act.op === "recreate") {
              if (isCap0) arenaWitnesses.cap0Recreate++;
              else arenaWitnesses.recreate++;
              stepLines.push(`    ${aExpr} = ${cFnName("makeArena")}(&ctx, 0u, ${cap}u); assert(ctx.trap_code == 0 && ctx.live_allocs == ${expectedAllocs});`);
            } else if (act.op === "reset") {
              if (!isCap0) arenaWitnesses.reset++;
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
              const prevOffset = state.arenas[act.arena].offset;
              if (outcome.value === undefined) {
                if (isCap0) arenaWitnesses.cap0OutOfSpace++;
                else {
                  arenaWitnesses.outOfSpace++;
                  if (act.len === 0 && act.kind !== "u8") arenaWitnesses.zeroLenAlignOverflow++;
                }
                stepLines.push(`    { ${optT} r = ${allocFn}(&ctx, &${aExpr}, ${act.len}u, ${initExpr}); assert(ctx.trap_code == 0 && !r.some); }`);
              } else {
                const v = outcome.value as ArenaBufStruct;
                if (isCap0) {
                  if (act.len === 0) arenaWitnesses.cap0ZeroLen++;
                } else {
                  if (act.kind === "u8") arenaWitnesses.allocU8++;
                  else if (act.kind === "i32") arenaWitnesses.allocI32++;
                  else arenaWitnesses.allocI64++;
                  if (act.len === 0) {
                    arenaWitnesses.zeroLen++;
                    if (act.kind !== "u8" && v.offset > prevOffset) arenaWitnesses.zeroLenAlignedPadding++;
                  }
                }
                stepLines.push(
                  `    { ${optT} r = ${allocFn}(&ctx, &${aExpr}, ${act.len}u, ${initExpr}); assert(ctx.trap_code == 0 && r.some && r.val.arena_id == ${v.arenaId}u && r.val.offset == ${v.offset}u && r.val.len == ${v.length}u && r.val.gen == ${v.gen}u); bs[${act.bufId}] = r.val; }`,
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
                  if (isCap0) {
                    if (outcome.code === "T012") arenaWitnesses.cap0T012++;
                    if (outcome.code === "T002") arenaWitnesses.cap0T002++;
                  } else {
                    if (outcome.code === "T012") arenaWitnesses.t012++;
                    if (outcome.code === "T002") arenaWitnesses.t002++;
                  }
                  stepLines.push(`    (void)${readFn}(&ctx, &${aExpr}, bs[${act.bufId}], ${act.idx}u); assert(ctx.trap_code == ${trapCodeNum(outcome.code)}); triad_clear_trap(&ctx);`);
                } else {
                  arenaWitnesses.readOk++;
                  const wantExpr = cElemLiteral(b.kind, outcome.value as number | bigint);
                  stepLines.push(`    assert(${readFn}(&ctx, &${aExpr}, bs[${act.bufId}], ${act.idx}u) == ${wantExpr} && ctx.trap_code == 0);`);
                }
              } else {
                const valExpr = cElemLiteral(b.kind, act.val);
                if (outcome.kind === "trap") {
                  if (isCap0) {
                    if (outcome.code === "T012") arenaWitnesses.cap0T012++;
                    if (outcome.code === "T002") arenaWitnesses.cap0T002++;
                  } else {
                    if (outcome.code === "T012") arenaWitnesses.t012++;
                    if (outcome.code === "T002") {
                      arenaWitnesses.t002++;
                      arenaWitnesses.oobWriteT002++;
                    }
                  }
                  stepLines.push(`    ${writeFn}(&ctx, &${aExpr}, bs[${act.bufId}], ${act.idx}u, ${valExpr}); assert(ctx.trap_code == ${trapCodeNum(outcome.code)}); triad_clear_trap(&ctx);`);
                } else {
                  arenaWitnesses.writeOk++;
                  if (!isCap0 && act.idx > 0) arenaWitnesses.nonZeroWriteOk++;
                  stepLines.push(`    ${writeFn}(&ctx, &${aExpr}, bs[${act.bufId}], ${act.idx}u, ${valExpr}); assert(ctx.trap_code == 0);`);
                }
              }
            } else {
              const _exhaustive: never = act;
              throw new Error(`unhandled ArenaAction: ${String(_exhaustive)}`);
            }

            // Per-step structural C struct assertions on offset, cap, and gen!
            const checks: string[] = [];
            for (const aIdx of [0, 1] as const) {
              const am = next.arenas[aIdx];
              if (!am.alive) continue;
              const vn = aIdx === 0 ? "a0" : "a1";
              checks.push(`${vn}.offset == ${am.offset}u && ${vn}.cap == ${cap}u && ${vn}.gen == ${am.gen}u`);
            }
            if (checks.length > 0) {
              stepLines.push(`    assert(${checks.join(" && ")});`);
            }
            state = next;
          }

          cLines.push(
            "  {",
            "    TriadCtx ctx;",
            "    triad_ctx_init(&ctx);",
            `    triad_arena a0 = ${cFnName("makeArena")}(&ctx, 0u, ${cap}u); assert(ctx.trap_code == 0 && a0.offset == 0u && a0.cap == ${cap}u);`,
            `    triad_arena a1 = ${cFnName("makeArena")}(&ctx, 0u, ${cap}u); assert(ctx.trap_code == 0 && a1.offset == 0u && a1.cap == ${cap}u);`,
            `    triad_arenabuf bs[${Math.max(1, state.nextBufId)}]; (void)bs;`,
            ...stepLines,
            ...(state.arenas[0].alive ? [`    ${arenaDrop}(&ctx, &a0);`] : []),
            ...(state.arenas[1].alive ? [`    ${arenaDrop}(&ctx, &a1);`] : []),
            "    assert(ctx.live_allocs == 0);",
            "  }",
          );
        }
      };

      emitArenaReplay(0, [6191, 6192], 35, true);
      emitArenaReplay(27, [6201, 6202, 6203, 6204], 50, false);

      cLines.push(
        "",
        "  /* --- 3. Model-driven Nested OwnedStruct + ReadonlyBox + Vec + trap-unwind (4 seeds x 45 steps) --- */",
      );

      const nestedWitnesses = {
        mutInnerPush: 0,
        leafRealloc: 0,
        overwriteMid: 0,
        overwriteLeafWithSpare: 0,
        popOrClear: 0,
        mutReadonlyBox: 0,
        moveSpareResultOk: 0,
        moveSpareResultErr: 0,
        moveSpareOptionSome: 0,
        moveSpareOptionNone: 0,
        probeResultVecErr: 0,
        mutVecClearAndTrap: 0,
        outerTrapUnwindTrue: 0,
        outerTrapUnwindFalse: 0,
        recreateTop: 0,
        recreateRb: 0,
        recreateSpare: 0,
      };

      const nestedModel = makeNestedModel("random");
      const PURE_C_UNSUPPORTED = new Set<NestedAction["op"]>([
        "refreshNested",
        "borrowLeafSlice",
        "disposeMidView",
        "borrowRbSlice",
        "moveSpareFailT003",
        "reentrantDisposeSpareInResultGetter",
        "reentrantPhase2DisposeSpare",
      ]);

      for (let seedIdx = 0; seedIdx < 4; seedIdx++) {
        const rng = createPrng(6301 + seedIdx);
        let state = nestedModel.init();
        assertModelInvariants(nestedModel, state);
        let leafCap = 4;
        let rbCap = 4;
        let spareCap = 4;
        const liveAllocs = (s: typeof state) =>
          (s.topAlive ? 1 : 0) + (s.rbAlive ? 1 : 0) + (s.spareAlive ? 1 : 0);

        cLines.push(
          "  {",
          "    TriadCtx ctx;",
          "    triad_ctx_init(&ctx);",
          `    ${outerTy} o = ${cFnName("makeOuter")}(&ctx, 0u, 10); assert(ctx.trap_code == 0 && ctx.live_allocs == 1);`,
          `    ${rbTy} rb = ${cFnName("makeReadonlyBox")}(&ctx, 0u, 5); assert(ctx.trap_code == 0 && ctx.live_allocs == 2);`,
          `    ${vecTy} spare = ${cFnName("makeFilledVec")}(&ctx, 0u, 1u, 33); assert(ctx.trap_code == 0 && ctx.live_allocs == 3);`,
        );

        for (let step = 0; step < 45; step++) {
          // Periodically interleave pure-C trap unwinding checks (`mutVecClearAndTrap` & `outerTrapUnwind`).
          if (state.topAlive && rng() < 0.14) {
            const pick = rng();
            if (pick < 0.34) {
              // mutVecClearAndTrap clears o.mid.leaf and traps T006; refresh model view before clearLeaf!
              const synced =
                state.leafView.inst !== state.topInst || state.leafView.epoch !== state.topEpoch
                  ? nestedModel.step(state, { op: "refreshNested" }).next
                  : state;
              const { next } = nestedModel.step(synced, { op: "clearLeaf" });
              assertModelInvariants(nestedModel, next);
              state = next;
              nestedWitnesses.mutVecClearAndTrap++;
              cLines.push(
                `    ${cFnName("mutVecClearAndTrap")}(&ctx, &o.f_mid.f_leaf); assert(ctx.trap_code == 6 && o.f_mid.f_leaf.len == 0u && o.f_mid.f_leaf.cap == ${leafCap}u && ctx.live_allocs == ${liveAllocs(state)}); triad_clear_trap(&ctx);`,
              );
            } else if (pick < 0.67) {
              nestedWitnesses.outerTrapUnwindTrue++;
              cLines.push(
                `    (void)${cFnName("outerTrapUnwind")}(&ctx, 0u, true); assert(ctx.trap_code == 6 && ctx.live_allocs == ${liveAllocs(state)}); triad_clear_trap(&ctx);`,
              );
            } else {
              nestedWitnesses.outerTrapUnwindFalse++;
              cLines.push(
                `    assert(${cFnName("outerTrapUnwind")}(&ctx, 0u, false) == 8 && ctx.trap_code == 0 && ctx.live_allocs == ${liveAllocs(state)});`,
              );
            }
            continue;
          }

          // Pure C ownership only executes live-owner transitions from the shared `makeNestedModel`!
          const legal = nestedModel.actions(state).filter((a) => {
            if (PURE_C_UNSUPPORTED.has(a.op)) return false;
            if (a.op === "overwriteLeafThroughMid") return state.topAlive && state.spareAlive;
            if (a.op === "overwriteMid" || a.op === "mutInnerPush" || a.op === "popLeaf" || a.op === "clearLeaf" || a.op === "disposeTop") {
              return state.topAlive;
            }
            if (a.op === "mutReadonlyBox" || a.op === "pushRbViaView" || a.op === "popRbViaView" || a.op === "clearRbViaView" || a.op === "disposeRb") {
              return state.rbAlive;
            }
            if (a.op === "moveSpareViaResult" && a.okFlag) return state.spareAlive;
            if (a.op === "moveSpareViaOption" && a.someFlag) return state.spareAlive;
            return true;
          });
          // Boost mutInnerPush slightly so leaf consistently crosses cap=4 -> 8 realloc!
          const pushes = legal.filter((a) => a.op === "mutInnerPush");
          const act =
            pushes.length > 0 && state.leaf.length <= 4 && rng() < 0.35
              ? pushes[0]!
              : legal[Math.floor(rng() * legal.length)]!;

          // Refresh midView/leafView in model before mutating live `o` (pure C always accesses `o.f_mid` directly).
          const preState =
            state.topAlive && (state.midView.inst !== state.topInst || state.midView.epoch !== state.topEpoch)
              ? nestedModel.step(state, { op: "refreshNested" }).next
              : state;
          const { next, outcome } = nestedModel.step(preState, act);
          assertModelInvariants(nestedModel, next);
          const allocs = liveAllocs(next);

          switch (act.op) {
            case "mutInnerPush": {
              let reallocated = false;
              if (preState.leaf.length >= leafCap) {
                leafCap *= 2;
                reallocated = true;
                nestedWitnesses.leafRealloc++;
              }
              nestedWitnesses.mutInnerPush++;
              cLines.push(
                `    assert(${cFnName("mutInnerPush")}(&ctx, &o.f_mid, ${act.v}) == ${next.leaf.length}u && o.f_mid.f_leaf.cap == ${leafCap}u && o.f_mid.f_n == ${next.midN} && ctx.trap_code == 0 && ctx.live_allocs == ${allocs});`,
              );
              if (reallocated) {
                cLines.push(`    assert(${cVecElemsAssert("o.f_mid.f_leaf", next.leaf)});`);
              }
              break;
            }
            case "popLeaf": {
              nestedWitnesses.popOrClear++;
              const wantSome = outcome.kind === "ok" && outcome.value !== undefined;
              cLines.push(
                wantSome
                  ? `    { ${optI32Ty} r = ${cFnName("mutVecPop")}(&ctx, &o.f_mid.f_leaf); assert(ctx.trap_code == 0 && r.some && r.val == ${outcome.value} && o.f_mid.f_leaf.len == ${next.leaf.length}u && ctx.live_allocs == ${allocs}); }`
                  : `    { ${optI32Ty} r = ${cFnName("mutVecPop")}(&ctx, &o.f_mid.f_leaf); assert(ctx.trap_code == 0 && !r.some && o.f_mid.f_leaf.len == 0u && ctx.live_allocs == ${allocs}); }`,
              );
              break;
            }
            case "clearLeaf":
              nestedWitnesses.popOrClear++;
              cLines.push(
                `    ${cFnName("mutVecClear")}(&ctx, &o.f_mid.f_leaf); assert(ctx.trap_code == 0 && o.f_mid.f_leaf.len == 0u && o.f_mid.f_leaf.cap == ${leafCap}u && ctx.live_allocs == ${allocs});`,
              );
              break;
            case "overwriteMid": {
              const nv = 50 + preState.seq;
              leafCap = 4;
              nestedWitnesses.overwriteMid++;
              // Uses compiled `setOuterMid` (IR dropField + fieldAssign + move) under ASan/UBSan!
              cLines.push(
                `    { ${innerTy} fresh = ${cFnName("makeInner")}(&ctx, 0u, ${nv}); assert(ctx.trap_code == 0); ${cFnName("setOuterMid")}(&ctx, &o, fresh); assert(ctx.trap_code == 0 && o.f_mid.f_n == ${nv} && ${cVecElemsAssert("o.f_mid.f_leaf", next.leaf)} && o.f_mid.f_leaf.cap == 4u && ctx.live_allocs == ${allocs}); }`,
              );
              break;
            }
            case "overwriteLeafThroughMid":
              leafCap = spareCap;
              spareCap = 0;
              nestedWitnesses.overwriteLeafWithSpare++;
              // Uses compiled `setInnerLeaf` (IR dropField + fieldAssign + move) under ASan/UBSan!
              cLines.push(
                `    { ${cFnName("setInnerLeaf")}(&ctx, &o.f_mid, spare); spare = (${vecTy}){0}; assert(ctx.trap_code == 0 && ${cVecElemsAssert("o.f_mid.f_leaf", next.leaf)} && o.f_mid.f_leaf.cap == ${leafCap}u && ctx.live_allocs == ${allocs}); }`,
              );
              break;
            case "disposeTop":
              leafCap = 0;
              cLines.push(`    ${outerDrop}(&ctx, &o); assert(ctx.trap_code == 0 && ctx.live_allocs == ${allocs});`);
              break;
            case "recreateTop":
              leafCap = 4;
              nestedWitnesses.recreateTop++;
              cLines.push(
                `    o = ${cFnName("makeOuter")}(&ctx, 0u, 10); assert(ctx.trap_code == 0 && o.f_mid.f_n == 10 && o.f_mid.f_leaf.len == 2u && o.f_mid.f_leaf.cap == 4u && ctx.live_allocs == ${allocs});`,
              );
              break;
            case "mutReadonlyBox":
              nestedWitnesses.mutReadonlyBox++;
              cLines.push(
                `    assert(${cFnName("mutReadonlyBoxBump")}(&ctx, &rb, ${act.inc}) == ${next.rbCount} && rb.f_count == ${next.rbCount} && ctx.trap_code == 0 && ctx.live_allocs == ${allocs});`,
              );
              break;
            case "pushRbViaView":
              if (preState.rbItems.length >= rbCap) rbCap *= 2;
              cLines.push(
                `    assert(${cFnName("mutVecPush")}(&ctx, &rb.f_items, ${act.v}) == ${next.rbItems.length}u && rb.f_items.cap == ${rbCap}u && ctx.trap_code == 0 && ctx.live_allocs == ${allocs});`,
              );
              break;
            case "popRbViaView": {
              nestedWitnesses.popOrClear++;
              const wantSome = outcome.kind === "ok" && outcome.value !== undefined;
              cLines.push(
                wantSome
                  ? `    { ${optI32Ty} r = ${cFnName("mutVecPop")}(&ctx, &rb.f_items); assert(ctx.trap_code == 0 && r.some && r.val == ${outcome.value} && rb.f_items.len == ${next.rbItems.length}u && ctx.live_allocs == ${allocs}); }`
                  : `    { ${optI32Ty} r = ${cFnName("mutVecPop")}(&ctx, &rb.f_items); assert(ctx.trap_code == 0 && !r.some && rb.f_items.len == 0u && ctx.live_allocs == ${allocs}); }`,
              );
              break;
            }
            case "clearRbViaView":
              nestedWitnesses.popOrClear++;
              cLines.push(
                `    ${cFnName("mutVecClear")}(&ctx, &rb.f_items); assert(ctx.trap_code == 0 && rb.f_items.len == 0u && rb.f_items.cap == ${rbCap}u && ctx.live_allocs == ${allocs});`,
              );
              break;
            case "disposeRb":
              rbCap = 0;
              cLines.push(`    ${rbDrop}(&ctx, &rb); assert(ctx.trap_code == 0 && ctx.live_allocs == ${allocs});`);
              break;
            case "recreateRb":
              rbCap = 4;
              nestedWitnesses.recreateRb++;
              cLines.push(
                `    rb = ${cFnName("makeReadonlyBox")}(&ctx, 0u, 5); assert(ctx.trap_code == 0 && rb.f_count == 0 && rb.f_items.len == 2u && rb.f_items.cap == 4u && ctx.live_allocs == ${allocs});`,
              );
              break;
            case "moveSpareViaResult":
              if (act.okFlag) {
                spareCap = 0;
                nestedWitnesses.moveSpareResultOk++;
                cLines.push(
                  `    { ${resVecNoneTy} r = {0}; r.tag = 1u; r.u.ok = spare; spare = (${vecTy}){0}; assert(${cFnName("takeResultVec")}(&ctx, r) == ${outcome.kind === "ok" ? outcome.value : 0} && ctx.trap_code == 0 && ctx.live_allocs == ${allocs}); }`,
                );
              } else {
                nestedWitnesses.moveSpareResultErr++;
                cLines.push(
                  `    { ${resVecNoneTy} r = {0}; r.tag = 2u; assert(${cFnName("takeResultVec")}(&ctx, r) == -1 && ctx.trap_code == 0 && ctx.live_allocs == ${allocs}); }`,
                );
              }
              break;
            case "moveSpareViaOption":
              if (act.someFlag) {
                spareCap = 0;
                nestedWitnesses.moveSpareOptionSome++;
                cLines.push(
                  `    { ${optVecTy} opt = {0}; opt.some = true; opt.val = spare; spare = (${vecTy}){0}; assert(${cFnName("takeOptionVec")}(&ctx, opt) == ${outcome.kind === "ok" ? outcome.value : 0} && ctx.trap_code == 0 && ctx.live_allocs == ${allocs}); }`,
                );
              } else {
                nestedWitnesses.moveSpareOptionNone++;
                cLines.push(
                  `    { ${optVecTy} opt = {0}; assert(${cFnName("takeOptionVec")}(&ctx, opt) == -2 && ctx.trap_code == 0 && ctx.live_allocs == ${allocs}); }`,
                );
              }
              break;
            case "probeResultVecErr":
              nestedWitnesses.probeResultVecErr++;
              cLines.push(
                `    { ${resVecEmptyTy} r = ${cFnName("makeResultVec")}(&ctx, 0u, false, 0); assert(ctx.trap_code == 0 && r.tag == 2u && ctx.live_allocs == ${allocs}); }`,
              );
              break;
            case "recreateSpare": {
              const v = 30 + preState.seq;
              spareCap = 4;
              nestedWitnesses.recreateSpare++;
              cLines.push(
                `    { ${resVecEmptyTy} r = ${cFnName("makeResultVec")}(&ctx, 0u, true, ${v}); assert(ctx.trap_code == 0 && r.tag == 1u); spare = r.u.ok; assert(spare.len == 1u && spare.cap == 4u && spare.data[0] == ${v} && ctx.live_allocs == ${allocs}); }`,
              );
              break;
            }
            default:
              throw new Error(`unexpected NestedAction in ASan replay: ${act.op}`);
          }
          state = next;
        }

        cLines.push(
          ...(state.topAlive ? [`    ${outerDrop}(&ctx, &o);`] : []),
          ...(state.rbAlive ? [`    ${rbDrop}(&ctx, &rb);`] : []),
          ...(state.spareAlive ? [`    ${vecDrop}(&ctx, &spare);`] : []),
          "    assert(ctx.live_allocs == 0);",
          "  }",
        );
      }

      cLines.push('  puts("ASAN_MBT_OK");', "  return 0;", "}");

      // Prove every key C replay branch was actually generated and executed!
      expect(poolWitnesses.cap0Full).toBeGreaterThan(0);
      expect(poolWitnesses.cap0T011).toBeGreaterThan(0);
      expect(poolWitnesses.cap0HasFalse).toBeGreaterThan(0);
      expect(poolWitnesses.cap0Recreate).toBeGreaterThan(0);
      expect(poolWitnesses.full).toBeGreaterThan(0);
      expect(poolWitnesses.t011).toBeGreaterThan(0);
      expect(poolWitnesses.abaStaleT011).toBeGreaterThan(0);
      expect(poolWitnesses.oldPoolOccupiedT011).toBeGreaterThan(0);
      expect(poolWitnesses.crossPoolT011).toBeGreaterThan(0);
      expect(poolWitnesses.abaReuse).toBeGreaterThan(0);
      expect(poolWitnesses.recreate).toBeGreaterThan(0);
      expect(poolWitnesses.hasTrue).toBeGreaterThan(0);
      expect(poolWitnesses.hasFalse).toBeGreaterThan(0);
      expect(poolWitnesses.getOk).toBeGreaterThan(0);
      expect(poolWitnesses.setOk).toBeGreaterThan(0);
      expect(poolWitnesses.removeOk).toBeGreaterThan(0);
      expect(arenaWitnesses.cap0ZeroLen).toBeGreaterThan(0);
      expect(arenaWitnesses.cap0OutOfSpace).toBeGreaterThan(0);
      expect(arenaWitnesses.cap0T012).toBeGreaterThan(0);
      expect(arenaWitnesses.cap0T002).toBeGreaterThan(0);
      expect(arenaWitnesses.cap0Recreate).toBeGreaterThan(0);
      expect(arenaWitnesses.allocU8).toBeGreaterThan(0);
      expect(arenaWitnesses.allocI32).toBeGreaterThan(0);
      expect(arenaWitnesses.allocI64).toBeGreaterThan(0);
      expect(arenaWitnesses.outOfSpace).toBeGreaterThan(0);
      expect(arenaWitnesses.t012).toBeGreaterThan(0);
      expect(arenaWitnesses.t002).toBeGreaterThan(0);
      expect(arenaWitnesses.zeroLen).toBeGreaterThan(0);
      expect(arenaWitnesses.zeroLenAlignedPadding).toBeGreaterThan(0);
      expect(arenaWitnesses.zeroLenAlignOverflow).toBeGreaterThan(0);
      expect(arenaWitnesses.readOk).toBeGreaterThan(0);
      expect(arenaWitnesses.writeOk).toBeGreaterThan(0);
      expect(arenaWitnesses.nonZeroWriteOk).toBeGreaterThan(0);
      expect(arenaWitnesses.oobWriteT002).toBeGreaterThan(0);
      expect(arenaWitnesses.reset).toBeGreaterThan(0);
      expect(arenaWitnesses.recreate).toBeGreaterThan(0);
      expect(nestedWitnesses.mutInnerPush).toBeGreaterThan(0);
      expect(nestedWitnesses.leafRealloc).toBeGreaterThan(0);
      expect(nestedWitnesses.overwriteMid).toBeGreaterThan(0);
      expect(nestedWitnesses.overwriteLeafWithSpare).toBeGreaterThan(0);
      expect(nestedWitnesses.popOrClear).toBeGreaterThan(0);
      expect(nestedWitnesses.mutReadonlyBox).toBeGreaterThan(0);
      expect(nestedWitnesses.moveSpareResultOk).toBeGreaterThan(0);
      expect(nestedWitnesses.moveSpareResultErr).toBeGreaterThan(0);
      expect(nestedWitnesses.moveSpareOptionSome).toBeGreaterThan(0);
      expect(nestedWitnesses.moveSpareOptionNone).toBeGreaterThan(0);
      expect(nestedWitnesses.probeResultVecErr).toBeGreaterThan(0);
      expect(nestedWitnesses.mutVecClearAndTrap).toBeGreaterThan(0);
      expect(nestedWitnesses.outerTrapUnwindTrue).toBeGreaterThan(0);
      expect(nestedWitnesses.outerTrapUnwindFalse).toBeGreaterThan(0);
      expect(nestedWitnesses.recreateTop).toBeGreaterThan(0);
      expect(nestedWitnesses.recreateRb).toBeGreaterThan(0);
      expect(nestedWitnesses.recreateSpare).toBeGreaterThan(0);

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
    }, 30_000);
  });
}
