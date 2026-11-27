// Rule-based finite-state model checking (BFS) & Model-Based Testing (MBT) for TriadScript Stage 2.
// Inspired by TLA+/Quint rule-driven verification: instead of ad-hoc hand-picked cases, each stateful
// subsystem is specified as an independent reference state machine + declarative invariants, checked
// exhaustively over a bounded finite world and fuzz-tested with seeded random walks against BOTH
// compiled C (Node-API) and freestanding Wasm backends simultaneously, plus standalone ASan/UBSan/LSan
// pure C core replay.
import { afterAll, beforeAll } from "vitest";
import { registerArenaSuite } from "./mbt/arena.ts";
import { registerAsanReplaySuite } from "./mbt/asan-replay.ts";
import { registerEngineSelfTests } from "./mbt/engine-self-test.ts";
import { compileMbtFixtures, disposeMbtFixtures, type CompiledMbtFixtures } from "./mbt/fixtures.ts";
import { registerLifecycleSuite } from "./mbt/lifecycle.ts";
import { registerNestedLifecycleSuite } from "./mbt/nested-lifecycle.ts";
import { registerPoolSuite } from "./mbt/pool.ts";
import { registerWasmAllocatorSuite } from "./mbt/wasm-allocator.ts";

let fixtures: CompiledMbtFixtures;
const getFixtures = (): CompiledMbtFixtures => fixtures;

beforeAll(() => {
  fixtures = compileMbtFixtures();
});

afterAll(() => {
  if (fixtures) disposeMbtFixtures(fixtures);
});

registerEngineSelfTests();
registerPoolSuite(getFixtures);
registerLifecycleSuite(getFixtures);
registerNestedLifecycleSuite(getFixtures);
registerArenaSuite(getFixtures);
registerWasmAllocatorSuite(getFixtures);
registerAsanReplaySuite(getFixtures);
