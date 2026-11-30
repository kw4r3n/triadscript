// Suite 5: Standalone ASan + UBSan + LSan Pure C Core Replay of Seeded MBT Traces (no -fwrapv)
// Reuses the Stage 2 & Stage 3 reference models (`makePoolModel`, `makeArenaModel`, `makeArenaMarkStackModel`,
// `makeNestedModel`, `makeAllocBudgetModel`, `makeRingCoreModel`, `makeResourceOrderedModel`) directly to emit
// exact C assertions calling compiled TriadScript functions under ASan+UBSan+LSan.
import type { TrapCode } from "@kw4r3n/triad-core";
import { cFnName, emitCCoreBundle } from "../../src/index.ts";
import { compileAndRunAsanC } from "../helpers.ts";
import { createPrng, type StateMachineModel } from "../mbt.ts";
import { makeAllocBudgetModel } from "./alloc-budget.ts";
import {
  ARENA_MAX_DEPTH,
  makeArenaMarkStackModel,
  makeArenaModel,
  type ArenaBufStruct,
  type ArenaMarkStruct,
  type ElemKind,
} from "./arena.ts";
import type { CompiledMbtFixtures, VitestApi } from "./fixtures.ts";
import { makeNestedModel, type NestedAction } from "./nested-lifecycle.ts";
import { makePoolModel, type PoolHandleStruct } from "./pool.ts";
import { makeResourceOrderedModel } from "./resource.ts";
import { makeRingCoreModel } from "./ring-spsc.ts";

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
      const optMarkTy = reg.cValType(fnByName.get("arenaMarkStrict")!.ret);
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
        clearNonEmpty: 0,
        firstHandleSome: 0,
        nextHandleSome: 0,
        nextHandleAfterRemove: 0,
        nextHandleT011: 0,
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
              if ((a.op === "insert" || a.op === "get" || a.op === "clear" || a.op === "firstHandle") && a.via === "managed") {
                return false;
              }
              if (
                cap === 0 &&
                a.pool === 0 &&
                (a.op === "has" || a.op === "set" || a.op === "remove" || a.op === "nextHandle") &&
                a.via === "managed"
              ) {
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
            } else if (act.op === "clear") {
              const hadLive = state.tokens.some(
                (t) => t.poolIdx === act.pool && t.poolId === state.pools[act.pool].poolId && t.alive,
              );
              if (!isCap0 && hadLive) poolWitnesses.clearNonEmpty++;
              stepLines.push(`    ${cFnName("poolClearStrict")}(&ctx, &${pExpr}); assert(ctx.trap_code == 0);`);
            } else if (act.op === "firstHandle") {
              if (outcome.kind !== "ok") {
                throw new Error(`unexpected trap ${outcome.code} on live Pool firstHandle in ASan replay`);
              }
              if (outcome.value === undefined) {
                stepLines.push(`    { ${optHandleTy} r = ${cFnName("poolFirstHandleStrict")}(&ctx, &${pExpr}); assert(ctx.trap_code == 0 && !r.some); }`);
              } else {
                const h = outcome.value as PoolHandleStruct;
                if (!isCap0) poolWitnesses.firstHandleSome++;
                stepLines.push(
                  `    { ${optHandleTy} r = ${cFnName("poolFirstHandleStrict")}(&ctx, &${pExpr}); assert(ctx.trap_code == 0 && r.some && r.val.pool_id == ${h.poolId}u && r.val.index == ${h.index}u && r.val.gen == ${h.gen}u); }`,
                );
              }
            } else if (act.op === "nextHandle") {
              if (outcome.kind === "trap") {
                if (!isCap0) poolWitnesses.nextHandleT011++;
                else poolWitnesses.cap0T011++;
                stepLines.push(`    (void)${cFnName("poolNextHandleStrict")}(&ctx, &${pExpr}, hs[${act.tok}]); assert(ctx.trap_code == ${trapCodeNum(outcome.code)}); triad_clear_trap(&ctx);`);
              } else if (outcome.value === undefined) {
                const tok = state.tokens.find((t) => t.id === act.tok);
                if (!isCap0 && tok && !tok.alive) poolWitnesses.nextHandleAfterRemove++;
                stepLines.push(`    { ${optHandleTy} r = ${cFnName("poolNextHandleStrict")}(&ctx, &${pExpr}, hs[${act.tok}]); assert(ctx.trap_code == 0 && !r.some); }`);
              } else {
                const h = outcome.value as PoolHandleStruct;
                if (!isCap0) {
                  poolWitnesses.nextHandleSome++;
                  const tok = state.tokens.find((t) => t.id === act.tok);
                  if (tok && !tok.alive) poolWitnesses.nextHandleAfterRemove++;
                }
                stepLines.push(
                  `    { ${optHandleTy} r = ${cFnName("poolNextHandleStrict")}(&ctx, &${pExpr}, hs[${act.tok}]); assert(ctx.trap_code == 0 && r.some && r.val.pool_id == ${h.poolId}u && r.val.index == ${h.index}u && r.val.gen == ${h.gen}u); }`,
                );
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
        markOk: 0,
        markOverflowUndefined: 0,
        rewindOk: 0,
        rewindT012: 0,
        cap0ZeroLen: 0,
        cap0OutOfSpace: 0,
        cap0T012: 0,
        cap0T002: 0,
        cap0Recreate: 0,
      };

      const emitArenaReplay = (
        cap: number,
        seeds: readonly number[],
        steps: number,
        isCap0: boolean,
        useStack16 = false,
      ): void => {
        const arenaModel = useStack16 ? makeArenaMarkStackModel(cap, "random") : makeArenaModel(cap, "random");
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
              !useStack16 && cap > 0 && allocs.length > 0 && rng() < 0.45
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
            } else if (act.op === "mark") {
              if (outcome.kind !== "ok") {
                throw new Error(`unexpected trap ${outcome.code} on live Arena mark in ASan replay`);
              }
              if (outcome.value === undefined) {
                arenaWitnesses.markOverflowUndefined++;
                stepLines.push(`    { ${optMarkTy} r = ${cFnName("arenaMarkStrict")}(&ctx, &${aExpr}); assert(ctx.trap_code == 0 && !r.some); }`);
              } else {
                const mv = outcome.value as ArenaMarkStruct;
                arenaWitnesses.markOk++;
                stepLines.push(
                  `    { ${optMarkTy} r = ${cFnName("arenaMarkStrict")}(&ctx, &${aExpr}); assert(ctx.trap_code == 0 && r.some && r.val.arena_id == ${mv.arenaId}u && r.val.offset == ${mv.offset}u && r.val.depth == ${mv.depth}u && r.val.gen == ${mv.gen}ULL); ms[${act.markId}] = r.val; }`,
                );
              }
            } else if (act.op === "rewind") {
              if (outcome.kind === "trap") {
                if (isCap0) arenaWitnesses.cap0T012++;
                else {
                  arenaWitnesses.t012++;
                  arenaWitnesses.rewindT012++;
                }
                stepLines.push(`    ${cFnName("arenaRewindStrict")}(&ctx, &${aExpr}, ms[${act.markId}]); assert(ctx.trap_code == ${trapCodeNum(outcome.code)}); triad_clear_trap(&ctx);`);
              } else {
                arenaWitnesses.rewindOk++;
                stepLines.push(`    ${cFnName("arenaRewindStrict")}(&ctx, &${aExpr}, ms[${act.markId}]); assert(ctx.trap_code == 0);`);
              }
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
                  `    { ${optT} r = ${allocFn}(&ctx, &${aExpr}, ${act.len}u, ${initExpr}); assert(ctx.trap_code == 0 && r.some && r.val.arena_id == ${v.arenaId}u && r.val.offset == ${v.offset}u && r.val.len == ${v.length}u && r.val.depth == ${v.depth}u && r.val.gen == ${v.gen}ULL); bs[${act.bufId}] = r.val; }`,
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

            // Per-step structural C struct assertions on offset, cap, depth, next_gen, and active epoch_at[0..depth]!
            const checks: string[] = [];
            for (const aIdx of [0, 1] as const) {
              const am = next.arenas[aIdx];
              if (!am.alive) continue;
              const vn = aIdx === 0 ? "a0" : "a1";
              checks.push(
                `${vn}.offset == ${am.offset}u && ${vn}.cap == ${cap}u && ${vn}.depth == ${am.depth}u && ((const triad_arena_meta *)(const void *)${vn}.buf)->next_gen == ${am.nextGen}ULL && ((const triad_arena_meta *)(const void *)${vn}.buf)->epoch_at[${am.depth}] == ${am.epochAt[am.depth]}ULL`,
              );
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
            `    triad_arenamark ms[${Math.max(1, state.nextMarkId)}]; (void)ms;`,
            ...stepLines,
            ...(state.arenas[0].alive ? [`    ${arenaDrop}(&ctx, &a0);`] : []),
            ...(state.arenas[1].alive ? [`    ${arenaDrop}(&ctx, &a1);`] : []),
            "    assert(ctx.live_allocs == 0);",
            "  }",
          );
        }
      };

      emitArenaReplay(0, [6191, 6192], 35, true);
      emitArenaReplay(27, [6201, 6202, 6203, 6204], 55, false);
      emitArenaReplay(64, [6251, 6252, 6253, 6254], 75, false, true);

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
      expect(poolWitnesses.clearNonEmpty).toBeGreaterThan(0);
      expect(poolWitnesses.firstHandleSome).toBeGreaterThan(0);
      expect(poolWitnesses.nextHandleSome).toBeGreaterThan(0);
      expect(poolWitnesses.nextHandleAfterRemove).toBeGreaterThan(0);
      expect(poolWitnesses.nextHandleT011).toBeGreaterThan(0);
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
      expect(arenaWitnesses.markOk).toBeGreaterThan(0);
      expect(arenaWitnesses.markOverflowUndefined).toBeGreaterThan(0);
      expect(arenaWitnesses.rewindOk).toBeGreaterThan(0);
      expect(arenaWitnesses.rewindT012).toBeGreaterThan(0);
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

      const stdout = compileAndRunAsanC(fixtures.dir, "mbt_asan_replay", bundle.code, cLines.join("\n"));
      expect(stdout.trim()).toBe("ASAN_MBT_OK");
    }, 35_000);

    test("replays Stage 3 seeded AllocBudget (T006 unwind under TRIAD_TRACK_ALLOCS=0/1), Ring<i32> SPSC (cap=1 & cap=4 + T014 + packed token lifecycle), and Resource LIFO trap-unwind traces under ASan+UBSan+LSan", () => {
      const fixtures = getFixtures();
      const bundle = emitCCoreBundle(fixtures.ir);
      const reg = bundle.registry;
      const fnByName = new Map(fixtures.ir.fns.map((f) => [f.name, f]));

      const vecTy = reg.cValType(fnByName.get("makeFilledVec")!.ret);
      const vecDrop = reg.dropFnName(fnByName.get("makeFilledVec")!.ret)!;
      const arenaDrop = reg.dropFnName(fnByName.get("makeArena")!.ret)!;
      const ringPairTy = reg.cValType(fnByName.get("makeRingI32")!.ret);
      const ringTxParam = fnByName.get("ringPushRt")!.params[0]!.ty;
      const ringRxParam = fnByName.get("ringPopRt")!.params[0]!.ty;
      const ringTxInner = ringTxParam.k === "mut" ? ringTxParam.inner : ringTxParam;
      const ringRxInner = ringRxParam.k === "mut" ? ringRxParam.inner : ringRxParam;
      const ringTxTy = reg.cValType(ringTxInner);
      const ringRxTy = reg.cValType(ringRxInner);
      const ringTxDrop = reg.dropFnName(ringTxInner)!;
      const ringRxDrop = reg.dropFnName(ringRxInner)!;
      const optI32Ty = reg.cValType(fnByName.get("ringPopRt")!.ret);
      const poolTy = reg.cValType(fnByName.get("makePool")!.ret);
      const poolDrop = reg.dropFnName(fnByName.get("makePool")!.ret)!;
      const optHandleTy = reg.cValType(fnByName.get("poolInsertStrict")!.ret);

      const cLines: string[] = [
        "int main(void) {",
        "  /* --- 1. Stage 3 AllocBudget (withAllocBudget) T006 unwind replay --- */",
      ];

      const budgetW = { multiTrap: 0, multiOk: 0, reallocTrap: 0, allocTrap: 0, allocOk: 0 };
      const budgetModel = makeAllocBudgetModel("random");
      for (const seed of [9101, 9102, 9103, 9104, 9105, 9106]) {
        const rng = createPrng(seed);
        let state = budgetModel.init();
        assertModelInvariants(budgetModel, state);
        const stepLines: string[] = [];

        for (let step = 0; step < 50; step++) {
          const legal = budgetModel.actions(state);
          const act = legal[Math.floor(rng() * legal.length)]!;
          const { next, outcome } = budgetModel.step(state, act);
          assertModelInvariants(budgetModel, next);

          if (act.op === "enterBudget" || act.op === "exitBudget") {
            stepLines.push(
              `    ctx.budget_live_limit = ${next.liveLimit}; ctx.budget_total_limit = ${next.totalLimit}; ctx.budget_forbid_alloc = ${next.forbidAny ? "true" : "false"};`,
            );
          } else if (act.op === "dispose") {
            if (act.slot === "a0") stepLines.push(`    ${arenaDrop}(&ctx, &a0); assert(ctx.trap_code == 0);`);
            else stepLines.push(`    ${vecDrop}(&ctx, &${act.slot}); assert(ctx.trap_code == 0);`);
          } else if (act.op === "allocVec") {
            const vn = act.slot === 0 ? "v0" : "v1";
            if (outcome.kind === "trap") {
              budgetW.allocTrap++;
              stepLines.push(
                `    { ${vecTy} t = ${cFnName("makeFilledVec")}(&ctx, 0u, ${act.len}u, ${act.init}); assert(ctx.trap_code == 6 && t.data == NULL); triad_clear_trap(&ctx); }`,
              );
            } else {
              budgetW.allocOk++;
              stepLines.push(
                `    ${vn} = ${cFnName("makeFilledVec")}(&ctx, 0u, ${act.len}u, ${act.init}); assert(ctx.trap_code == 0 && ${vn}.len == ${act.len}u);`,
              );
            }
          } else if (act.op === "allocArena") {
            if (outcome.kind === "trap") {
              budgetW.allocTrap++;
              stepLines.push(
                `    { triad_arena t = ${cFnName("makeArena")}(&ctx, 0u, ${act.bytes}u); assert(ctx.trap_code == 6 && t.buf == NULL); triad_clear_trap(&ctx); }`,
              );
            } else {
              budgetW.allocOk++;
              stepLines.push(
                `    a0 = ${cFnName("makeArena")}(&ctx, 0u, ${act.bytes}u); assert(ctx.trap_code == 0 && a0.cap == ${act.bytes}u);`,
              );
            }
          } else if (act.op === "pushVec") {
            const vn = act.slot === 0 ? "v0" : "v1";
            if (outcome.kind === "trap") {
              budgetW.reallocTrap++;
              stepLines.push(
                `    (void)${cFnName("mutVecPush")}(&ctx, &${vn}, ${act.val}); assert(ctx.trap_code == 6); triad_clear_trap(&ctx);`,
              );
            } else {
              stepLines.push(
                `    assert(${cFnName("mutVecPush")}(&ctx, &${vn}, ${act.val}) == ${outcome.value}u && ctx.trap_code == 0);`,
              );
            }
          } else if (act.op === "reserveVec") {
            const vn = act.slot === 0 ? "v0" : "v1";
            if (outcome.kind === "trap") {
              budgetW.reallocTrap++;
              stepLines.push(
                `    (void)${cFnName("mutVecReserve")}(&ctx, &${vn}, ${act.minCap}u); assert(ctx.trap_code == 6); triad_clear_trap(&ctx);`,
              );
            } else {
              stepLines.push(
                `    assert(${cFnName("mutVecReserve")}(&ctx, &${vn}, ${act.minCap}u) == ${outcome.value}u && ctx.trap_code == 0);`,
              );
            }
          } else if (act.op === "multiUnwind") {
            if (outcome.kind === "trap") {
              budgetW.multiTrap++;
              stepLines.push(
                `    (void)${cFnName("budgetMultiUnwind")}(&ctx, 0u); assert(ctx.trap_code == 6); triad_clear_trap(&ctx);`,
              );
            } else {
              budgetW.multiOk++;
              stepLines.push(
                `    assert(${cFnName("budgetMultiUnwind")}(&ctx, 0u) == ${outcome.value} && ctx.trap_code == 0);`,
              );
            }
          } else if (act.op === "multiUnwindRet") {
            if (outcome.kind === "trap") {
              budgetW.multiTrap++;
              stepLines.push(
                `    { ${vecTy} t = ${cFnName("budgetMultiUnwindRet")}(&ctx, 0u); assert(ctx.trap_code == 6 && t.data == NULL); triad_clear_trap(&ctx); }`,
              );
            } else {
              budgetW.multiOk++;
              stepLines.push(
                `    v0 = ${cFnName("budgetMultiUnwindRet")}(&ctx, 0u); assert(ctx.trap_code == 0 && v0.len == 5u && v0.cap == 8u);`,
              );
            }
          }

          stepLines.push(
            `    assert(ctx.live_allocs == ${next.liveAllocs} && ctx.live_bytes == ${next.liveBytes} && ctx.peak_bytes == ${next.peakBytes} && ctx.total_allocs == ${next.totalAllocs}ULL && ctx.total_alloc_bytes == ${next.totalAllocBytes}ULL && ctx.total_reallocs == ${next.totalReallocs}ULL);`,
            "#if defined(TRIAD_TRACK_ALLOCS) && TRIAD_TRACK_ALLOCS",
            `    assert(ctx.alloc_sites_len == ${next.liveAllocs}u);`,
            "#endif",
          );
          state = next;
        }

        cLines.push(
          "  {",
          "    TriadCtx ctx;",
          "    triad_ctx_init(&ctx);",
          `    ${vecTy} v0 = {0}; ${vecTy} v1 = {0}; triad_arena a0 = {0}; (void)v0; (void)v1; (void)a0;`,
          ...stepLines,
          "    ctx.budget_live_limit = -1; ctx.budget_total_limit = -1; ctx.budget_forbid_alloc = false;",
          ...(state.v0 ? [`    ${vecDrop}(&ctx, &v0);`] : []),
          ...(state.v1 ? [`    ${vecDrop}(&ctx, &v1);`] : []),
          ...(state.a0 ? [`    ${arenaDrop}(&ctx, &a0);`] : []),
          "    assert(ctx.live_allocs == 0 && ctx.live_bytes == 0);",
          "#if defined(TRIAD_TRACK_ALLOCS) && TRIAD_TRACK_ALLOCS",
          "    assert(ctx.alloc_sites_len == 0u);",
          "#endif",
          "    triad_ctx_destroy(&ctx);",
          "  }",
        );
      }

      // 2. Stage 3 Pool UINT32_MAX retirement across both remove() and clear() + firstHandle/nextHandle
      cLines.push(
        "",
        "  /* --- 2. Pool UINT32_MAX generation retirement via remove() and clear() + firstHandle/nextHandle --- */",
        "  {",
        "    TriadCtx ctx;",
        "    triad_ctx_init(&ctx);",
        `    ${poolTy} p = ${cFnName("makePool")}(&ctx, 0u, 3u); assert(ctx.trap_code == 0);`,
        `    ${optHandleTy} h0 = ${cFnName("poolInsertStrict")}(&ctx, &p, 10);`,
        `    ${optHandleTy} h1 = ${cFnName("poolInsertStrict")}(&ctx, &p, 20);`,
        `    ${optHandleTy} h2 = ${cFnName("poolInsertStrict")}(&ctx, &p, 30);`,
        "    assert(h0.some && h1.some && h2.some);",
        "    p.gens[h0.val.index] = UINT32_MAX; h0.val.gen = UINT32_MAX;",
        `    assert(${cFnName("poolRemoveStrict")}(&ctx, &p, h0.val) == 10 && ctx.trap_code == 0);`,
        "    // Slot h0 retired -> free_top == 0 even though len == 2; nextHandle(h0) still walks live slots > h0.index!",
        "    assert(p.len == 2u && p.free_top == 0u);",
        `    assert(!${cFnName("poolInsertStrict")}(&ctx, &p, 40).some);`,
        "    p.gens[h1.val.index] = UINT32_MAX;",
        `    ${cFnName("poolClearStrict")}(&ctx, &p);`,
        "    // Slot h1 retired on clear(), only h2 returned to free_stack!",
        "    assert(p.len == 0u && p.free_top == 1u);",
        `    assert(!${cFnName("poolFirstHandleStrict")}(&ctx, &p).some);`,
        `    ${optHandleTy} h3 = ${cFnName("poolInsertStrict")}(&ctx, &p, 99);`,
        `    assert(h3.some && h3.val.index == h2.val.index && !${cFnName("poolInsertStrict")}(&ctx, &p, 100).some);`,
        `    ${optHandleTy} fh = ${cFnName("poolFirstHandleStrict")}(&ctx, &p);`,
        "    assert(fh.some && fh.val.index == h3.val.index && fh.val.gen == h3.val.gen);",
        `    assert(!${cFnName("poolNextHandleStrict")}(&ctx, &p, fh.val).some);`,
        `    ${poolDrop}(&ctx, &p);`,
        "    assert(ctx.live_allocs == 0 && ctx.live_bytes == 0);",
        "    triad_ctx_destroy(&ctx);",
        "  }",
      );

      // 3. Stage 3 Ring<i32> pure C TriadRing SPSC replay (cap=1 & cap=4 + T014 + packed token claim/reclaim)
      cLines.push("", "  /* --- 3. Ring<i32> pure C TriadRing SPSC + packed-token registry replay --- */");
      const ringW = { pushOk: 0, pushFull: 0, popOk: 0, popEmpty: 0, t014: 0, reclaim: 0 };
      const emitRingReplay = (cap: number, seeds: readonly number[], steps: number): void => {
        const ringModel = makeRingCoreModel(cap, "random");
        for (const seed of seeds) {
          const rng = createPrng(seed);
          let state = ringModel.init();
          assertModelInvariants(ringModel, state);
          const stepLines: string[] = [];

          for (let step = 0; step < steps; step++) {
            const legal = ringModel.actions(state).filter((a) => {
              if (a.op === "transferRxToSecond" || a.op === "transferTxToSecond") return false;
              if (a.op === "push" && !state.txAlive) return false;
              if (a.op === "pop" && !state.rxAlive) return false;
              return true;
            });
            const act = legal[Math.floor(rng() * legal.length)]!;
            const { next, outcome } = ringModel.step(state, act);
            assertModelInvariants(ringModel, next);
            const expAllocs = (next.txAlive ? 1 : 0) + (next.rxAlive ? 1 : 0);

            if (act.op === "invalidCap") {
              ringW.t014++;
              stepLines.push(
                `    { ${ringPairTy} bad = ${cFnName("makeRingI32")}(&ctx, 0u, ${act.badCap}u); assert(ctx.trap_code == 14 && bad.f_tx.ring == NULL && bad.f_rx.ring == NULL); triad_clear_trap(&ctx); }`,
              );
            } else if (act.op === "reclaimUnreadRing") {
              ringW.reclaim++;
              stepLines.push(
                `    { ${ringPairTy} tmp = ${cFnName("makeRingI32")}(&ctx, 0u, 2u); assert(ctx.trap_code == 0); TriadRing *rr = tmp.f_rx.ring; triad_ring_mark_packed_raw(rr, false); triad_ring_untrack_raw(&ctx, rr, false); tmp.f_rx.ring = NULL; assert(triad_ring_reclaim_packed_raw((uint64_t)(uintptr_t)rr, false)); assert(!triad_ring_reclaim_packed_raw((uint64_t)(uintptr_t)rr, false)); ${ringTxDrop}(&ctx, &tmp.f_tx); }`,
              );
            } else if (act.op === "dropTx") {
              stepLines.push(`    ${ringTxDrop}(&ctx, &tx); assert(ctx.live_allocs == ${expAllocs});`);
            } else if (act.op === "dropRx") {
              stepLines.push(`    ${ringRxDrop}(&ctx, &rx); assert(ctx.live_allocs == ${expAllocs});`);
            } else if (act.op === "push") {
              const want = outcome.kind === "ok" && outcome.value === true;
              if (want) ringW.pushOk++;
              else ringW.pushFull++;
              stepLines.push(
                `    assert(${cFnName("ringPushRt")}(&ctx, &tx, ${state.nextVal}) == ${want ? "true" : "false"} && ctx.trap_code == 0);`,
              );
            } else if (act.op === "pop") {
              if (outcome.kind === "ok" && outcome.value !== undefined) {
                ringW.popOk++;
                stepLines.push(
                  `    { ${optI32Ty} r = ${cFnName("ringPopRt")}(&ctx, &rx); assert(ctx.trap_code == 0 && r.some && r.val == ${outcome.value}); }`,
                );
              } else {
                ringW.popEmpty++;
                stepLines.push(
                  `    { ${optI32Ty} r = ${cFnName("ringPopRt")}(&ctx, &rx); assert(ctx.trap_code == 0 && !r.some); }`,
                );
              }
            }
            state = next;
          }

          cLines.push(
            "  {",
            "    TriadCtx ctx;",
            "    triad_ctx_init(&ctx);",
            `    ${ringPairTy} pair = ${cFnName("makeRingI32")}(&ctx, 0u, ${cap}u); assert(ctx.trap_code == 0 && ctx.live_allocs == 2);`,
            `    ${ringTxTy} tx = pair.f_tx; ${ringRxTy} rx = pair.f_rx; pair = (${ringPairTy}){0}; (void)pair;`,
            ...stepLines,
            ...(state.txAlive ? [`    ${ringTxDrop}(&ctx, &tx);`] : []),
            ...(state.rxAlive ? [`    ${ringRxDrop}(&ctx, &rx);`] : []),
            "    assert(ctx.live_allocs == 0 && ctx.live_bytes == 0);",
            "    triad_ctx_destroy(&ctx);",
            "  }",
          );
        }
      };
      emitRingReplay(1, [9201, 9202], 35);
      emitRingReplay(4, [9211, 9212, 9213], 45);

      // 3b. Stage 3 Resource normal-exit at call_depth==2048 & recursive Resource cleanup (no SIGSEGV, 0 leaks) under ASan+UBSan+LSan!
      cLines.push(
        "",
        "  /* --- 3b. Resource normal-exit at TRIAD_MAX_CALL_DEPTH (2048) & recursive Resource cleanup guard --- */",
        "  {",
        "    TriadCtx ctx;",
        "    triad_ctx_init(&ctx);",
        "    triad_ctx_init_stack_limit(&ctx);",
        `    ${ringPairTy} p1 = ${cFnName("makeRingI32")}(&ctx, 0u, 4u);`,
        `    ${ringPairTy} p2 = ${cFnName("makeRingI32")}(&ctx, 0u, 4u);`,
        "    assert(ctx.trap_code == 0);",
        `    assert(${cFnName("resSafeAtMaxDepth")}(&ctx, 0u, p1.f_tx, p2.f_tx, 2048) == 42 && ctx.trap_code == 0);`,
        `    { ${optI32Ty} o1 = ${cFnName("ringPopRt")}(&ctx, &p1.f_rx); ${optI32Ty} o2 = ${cFnName("ringPopRt")}(&ctx, &p2.f_rx); assert(o1.some && o1.val == 1 && o2.some && o2.val == 2); }`,
        `    ${ringRxDrop}(&ctx, &p1.f_rx); ${ringRxDrop}(&ctx, &p2.f_rx);`,
        "    assert(ctx.live_allocs == 0 && ctx.live_bytes == 0 && ctx.call_depth == 0u && ctx.cleanup_depth == 0u && ctx.unwinding == 0u);",
        `    ${cFnName("resSafeRecursiveCleanupTrap")}(&ctx, 0u);`,
        "    assert(ctx.trap_code == 1 && ctx.live_allocs == 0 && ctx.live_bytes == 0 && ctx.call_depth == 0u && ctx.cleanup_depth == 0u && ctx.unwinding == 0u);",
        "    triad_clear_trap(&ctx);",
        `    ${cFnName("resSafeRecursiveCleanupNormal")}(&ctx, 0u);`,
        "    assert(ctx.trap_code == 6 && ctx.live_allocs == 0 && ctx.live_bytes == 0 && ctx.call_depth == 0u && ctx.cleanup_depth == 0u && ctx.unwinding == 0u);",
        "    triad_clear_trap(&ctx);",
        "    triad_ctx_destroy(&ctx);",
        "  }",
      );

      cLines.push('  puts("STAGE3_CORE_ASAN_OK");', "  return 0;", "}");

      expect(budgetW.multiTrap).toBeGreaterThan(0);
      expect(budgetW.multiOk).toBeGreaterThan(0);
      expect(budgetW.reallocTrap).toBeGreaterThan(0);
      expect(budgetW.allocTrap).toBeGreaterThan(0);
      expect(budgetW.allocOk).toBeGreaterThan(0);
      expect(ringW.pushOk).toBeGreaterThan(0);
      expect(ringW.pushFull).toBeGreaterThan(0);
      expect(ringW.popOk).toBeGreaterThan(0);
      expect(ringW.popEmpty).toBeGreaterThan(0);
      expect(ringW.t014).toBeGreaterThan(0);
      expect(ringW.reclaim).toBeGreaterThan(0);

      // Run under BOTH #define TRIAD_TRACK_ALLOCS 1 AND #define TRIAD_TRACK_ALLOCS 0!
      expect(
        compileAndRunAsanC(
          fixtures.dir,
          "mbt_stage3_core_tracked",
          `#define TRIAD_TRACK_ALLOCS 1\n${bundle.code}`,
          cLines.join("\n"),
        ).trim(),
      ).toBe("STAGE3_CORE_ASAN_OK");
      expect(
        compileAndRunAsanC(
          fixtures.dir,
          "mbt_stage3_core_disabled",
          `#define TRIAD_TRACK_ALLOCS 0\n${bundle.code}`,
          cLines.join("\n"),
        ).trim(),
      ).toBe("STAGE3_CORE_ASAN_OK");

      // 4. Stage 3 Resource LIFO trap-unwind pure C replay (exact ordered log + trap codes + 0 leaks)!
      const resBundle = emitCCoreBundle(fixtures.cResourceIr);
      const rReg = resBundle.registry;
      const rFnByName = new Map(fixtures.cResourceIr.fns.map((f) => [f.name, f]));
      const rPairTy = rReg.cValType(rFnByName.get("makeResRing")!.ret);
      const rVecTy = rReg.cValType(rFnByName.get("resOrderedMain")!.ret);
      const rVecDrop = rReg.dropFnName(rFnByName.get("resOrderedMain")!.ret)!;
      const rPairStruct = rFnByName.get("makeResRing")!.ret;
      const rRxField = rPairStruct.k === "record" ? rPairStruct.fields.find((f) => f.name === "rx")!.type : rPairStruct;
      const rRxDrop = rReg.dropFnName(rRxField)!;
      const rRxPfx = rReg.ringRxHelperPrefix(rRxField as Parameters<typeof rReg.ringRxHelperPrefix>[0]);

      const resModel = makeResourceOrderedModel("random");
      const resCLines: string[] = [
        "int main(void) {",
        "  TriadCtx ctx;",
        "  triad_ctx_init(&ctx);",
      ];
      const resW = { mainOk: 0, mainTrap: 0, loopExec: 0, callDepthTrap: 0 };

      for (const seed of [9301, 9302, 9303]) {
        const rng = createPrng(seed);
        let state = resModel.init();
        assertModelInvariants(resModel, state);

        for (let step = 0; step < 40; step++) {
          const legal = resModel.actions(state);
          const act = legal[Math.floor(rng() * legal.length)]!;
          const { next, outcome: expected } = resModel.step(state, act);
          assertModelInvariants(resModel, next);

          if (act.op === "execMain" || act.op === "execLoop" || act.op === "execCallDepth") {
            const logChecks = expected.log.map(
              (code, idx) =>
                `    { __auto_type e_${idx} = ${rRxPfx}_pop(&rx); assert(e_${idx}.some && e_${idx}.val == ${code}); }`,
            );
            logChecks.push(`    { __auto_type e_end = ${rRxPfx}_pop(&rx); assert(!e_end.some); }`);

            if (act.op === "execMain") {
              if (expected.outcome.kind === "trap") {
                resW.mainTrap++;
                resCLines.push(
                  "  {",
                  `    ${rPairTy} p = ${cFnName("makeResRing")}(&ctx, 0u, 16u); assert(ctx.trap_code == 0);`,
                  "    __auto_type tx = p.f_tx; __auto_type rx = p.f_rx;",
                  `    ${rVecTy} v = ${cFnName("resOrderedMain")}(&ctx, 0u, tx, ${state.depth}, ${state.t1}, ${state.t2}, ${state.t3}, ${state.takeMask}, ${state.exitMode});`,
                  `    assert(ctx.trap_code == ${trapCodeNum(expected.outcome.code)} && v.data == NULL);`,
                  "    triad_clear_trap(&ctx);",
                  ...logChecks,
                  `    ${rRxDrop}(&ctx, &rx);`,
                  "    assert(ctx.live_allocs == 0 && ctx.live_bytes == 0);",
                  "  }",
                );
              } else {
                resW.mainOk++;
                resCLines.push(
                  "  {",
                  `    ${rPairTy} p = ${cFnName("makeResRing")}(&ctx, 0u, 16u); assert(ctx.trap_code == 0);`,
                  "    __auto_type tx = p.f_tx; __auto_type rx = p.f_rx;",
                  `    ${rVecTy} v = ${cFnName("resOrderedMain")}(&ctx, 0u, tx, ${state.depth}, ${state.t1}, ${state.t2}, ${state.t3}, ${state.takeMask}, ${state.exitMode});`,
                  `    assert(ctx.trap_code == 0 && v.len >= 1u && v.data[0] == ${expected.outcome.value});`,
                  `    ${rVecDrop}(&ctx, &v);`,
                  ...logChecks,
                  `    ${rRxDrop}(&ctx, &rx);`,
                  "    assert(ctx.live_allocs == 0 && ctx.live_bytes == 0);",
                  "  }",
                );
              }
            } else if (act.op === "execLoop") {
              resW.loopExec++;
              const callExpr = `${cFnName("resOrderedLoop")}(&ctx, 0u, tx, ${act.outerTrap}, ${act.innerTrap}, ${act.loopMode})`;
              resCLines.push(
                "  {",
                `    ${rPairTy} p = ${cFnName("makeResRing")}(&ctx, 0u, 16u); assert(ctx.trap_code == 0);`,
                "    __auto_type tx = p.f_tx; __auto_type rx = p.f_rx;",
                expected.outcome.kind === "trap"
                  ? `    (void)${callExpr}; assert(ctx.trap_code == ${trapCodeNum(expected.outcome.code)}); triad_clear_trap(&ctx);`
                  : `    assert(${callExpr} == ${expected.outcome.value} && ctx.trap_code == 0);`,
                ...logChecks,
                `    ${rRxDrop}(&ctx, &rx);`,
                "    assert(ctx.live_allocs == 0 && ctx.live_bytes == 0);",
                "  }",
              );
            } else {
              if (expected.outcome.kind === "trap") resW.callDepthTrap++;
              const callExpr = `${cFnName("resOrderedCallDepth")}(&ctx, 0u, tx, ${act.depth})`;
              resCLines.push(
                "  {",
                `    ${rPairTy} p = ${cFnName("makeResRing")}(&ctx, 0u, 16u); assert(ctx.trap_code == 0);`,
                "    __auto_type tx = p.f_tx; __auto_type rx = p.f_rx;",
                expected.outcome.kind === "trap"
                  ? `    (void)${callExpr}; assert(ctx.trap_code == ${trapCodeNum(expected.outcome.code)}); triad_clear_trap(&ctx);`
                  : `    assert(${callExpr} == ${expected.outcome.value} && ctx.trap_code == 0);`,
                ...logChecks,
                `    ${rRxDrop}(&ctx, &rx);`,
                "    assert(ctx.live_allocs == 0 && ctx.live_bytes == 0);",
                "  }",
              );
            }
          }
          state = next;
        }
      }
      resCLines.push(
        "  assert(ctx.live_allocs == 0 && ctx.live_bytes == 0);",
        "  triad_ctx_destroy(&ctx);",
        '  puts("STAGE3_RESOURCE_ASAN_OK");',
        "  return 0;",
        "}",
      );

      expect(resW.mainOk).toBeGreaterThan(0);
      expect(resW.mainTrap).toBeGreaterThan(0);
      expect(resW.loopExec).toBeGreaterThan(0);
      expect(resW.callDepthTrap).toBeGreaterThan(0);
      expect(ARENA_MAX_DEPTH).toBe(16);

      expect(
        compileAndRunAsanC(
          fixtures.dir,
          "mbt_stage3_resource_asan",
          `#define TRIAD_TRACK_ALLOCS 1\n${resBundle.code}`,
          resCLines.join("\n"),
        ).trim(),
      ).toBe("STAGE3_RESOURCE_ASAN_OK");
    }, 45_000);
  });
}
