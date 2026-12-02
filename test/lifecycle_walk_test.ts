// Seeded random walk over the lifecycle port: the model's invariants and transition properties
// are asserted after every step, and every operation must be exercised at least once. Independent
// of the fixtures (deeper than the depth-1 conformance, wider than the witnesses).

import { assert, assertEquals } from "@std/assert";
import {
  allLifecycleActions,
  applyLifecycle,
  LIFECYCLE_ACTIONS,
  LIFECYCLE_INIT,
  type LifecycleAction,
  type LifecycleState,
  violatedInvariants,
  violatedTransitions,
} from "../src/core/lifecycle.ts";

/** mulberry32: a small deterministic PRNG. */
function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// The environment's inputs: the rest is baton's own progress.
const INPUTS = new Set([
  "env",
  "env_answers",
  "crash",
  "orch_dies",
  "e3_timeout",
  "set_flag",
  "orch_threshold",
  "begin_day_end",
  "begin_away",
  "begin_return",
  "start",
]);

const SEEDS = [1, 2, 3, 4, 5, 6];
const STEPS_PER_SEED = 10_000;

Deno.test("lifecycle random walk: invariants and transitions hold after every step", () => {
  const all = allLifecycleActions();
  const exercised = new Map<string, number>();
  const phases = new Set<string>();
  let total = 0;
  for (const seed of SEEDS) {
    const rnd = prng(seed);
    let s: LifecycleState = LIFECYCLE_INIT;
    for (let i = 0; i < STEPS_PER_SEED; i++) {
      const progress: { a: LifecycleAction; s: LifecycleState }[] = [];
      const inputs: { a: LifecycleAction; s: LifecycleState }[] = [];
      for (const a of all) {
        const r = applyLifecycle(s, a);
        if (!r.ok) continue;
        (INPUTS.has(a.name) ? inputs : progress).push({ a, s: r.state });
      }
      // Mostly baton's own steps; the environment (never fair in the model) acts less often, so
      // a day end / day start chain is mostly completed rather than interrupted.
      const pool = progress.length > 0 && (inputs.length === 0 || rnd() < 0.8) ? progress : inputs;
      if (pool.length === 0) break;
      const pick = pool[Math.floor(rnd() * pool.length)];
      assertEquals(violatedTransitions(s, pick.s), [], `seed ${seed} step ${i} ${pick.a.name}`);
      assertEquals(violatedInvariants(pick.s), [], `seed ${seed} step ${i} ${pick.a.name}`);
      exercised.set(pick.a.name, (exercised.get(pick.a.name) ?? 0) + 1);
      phases.add(pick.s.phase);
      s = pick.s;
      total++;
    }
  }
  const missing = LIFECYCLE_ACTIONS.filter((n) => !exercised.has(n));
  console.log(
    `lifecycle walk: ${total} steps over ${SEEDS.length} seeds, ${exercised.size}/` +
      `${LIFECYCLE_ACTIONS.length} operations, ${phases.size} phases; not exercised: ` +
      `${missing.length === 0 ? "none" : missing.join(", ")}`,
  );
  assert(total >= 20_000);
  assertEquals(missing, []);
});
