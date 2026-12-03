// Rule-based finite-state model checking (BFS) & Model-Based Testing (MBT) for TriadScript Stage 2 & Stage 3.
// Inspired by TLA+/Quint rule-driven verification: instead of ad-hoc hand-picked cases, each stateful
// subsystem is specified as an independent reference state machine + declarative invariants, checked
// exhaustively over a bounded finite world and fuzz-tested with seeded random walks against BOTH
// compiled C (Node-API) and freestanding Wasm backends simultaneously, plus standalone ASan/UBSan/LSan
// pure C core replay.
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { HAS_ASAN } from "./helpers.ts";
import { registerAllocBudgetSuite } from "./mbt/alloc-budget.ts";
import { registerArenaSuite } from "./mbt/arena.ts";
import { registerAsanReplaySuite } from "./mbt/asan-replay.ts";
import { registerEngineSelfTests } from "./mbt/engine-self-test.ts";
import { compileMbtFixtures, disposeMbtFixtures, type CompiledMbtFixtures } from "./mbt/fixtures.ts";
import { registerLifecycleSuite } from "./mbt/lifecycle.ts";
import { registerNestedLifecycleSuite } from "./mbt/nested-lifecycle.ts";
import { registerPoolSuite } from "./mbt/pool.ts";
import { registerResourceSuite } from "./mbt/resource.ts";
import { registerRingSpscSuite } from "./mbt/ring-spsc.ts";
import { registerWasmAllocatorSuite } from "./mbt/wasm-allocator.ts";

const vt = { describe, expect, test };
let fixtures: CompiledMbtFixtures;
const getFixtures = (): CompiledMbtFixtures => fixtures;

beforeAll(() => {
  fixtures = compileMbtFixtures();
}, 60_000);

afterAll(() => {
  if (fixtures) disposeMbtFixtures(fixtures);
});

registerEngineSelfTests(vt);
registerPoolSuite(getFixtures, vt);
registerLifecycleSuite(getFixtures, vt);
registerNestedLifecycleSuite(getFixtures, vt);
registerArenaSuite(getFixtures, vt);
registerWasmAllocatorSuite(getFixtures, vt);
registerAllocBudgetSuite(getFixtures, vt);
registerRingSpscSuite(getFixtures, vt);
registerResourceSuite(getFixtures, vt);
if (HAS_ASAN) registerAsanReplaySuite(getFixtures, vt);
