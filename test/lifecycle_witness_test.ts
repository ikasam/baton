// Witness replay of the lifecycle model: every `reachable` witness of `fslc verify` (depth 32) is
// replayed step by step through applyLifecycle and the full state is compared after each action.
// The witnesses reach the S/E chains (up to 22 steps) that the depth-1 conformance fixture cannot.
// Runs from the committed fixture (no fslc needed); regenerate with `deno task witnesses:gen`.

import { assert, assertEquals } from "@std/assert";
import {
  fixtureHeader,
  LIFECYCLE_SPEC,
  LIFECYCLE_WITNESS_ARGS,
  LIFECYCLE_WITNESS_FIXTURE,
  readGzipJson,
} from "../scripts/conformance_lib.ts";
import {
  applyLifecycle,
  LIFECYCLE_INIT,
  type LifecycleAction,
  type LifecycleState,
  violatedInvariants,
  violatedTransitions,
  WORKERS,
} from "../src/core/lifecycle.ts";

interface Witnesses {
  header: Record<string, unknown>;
  witnesses: Record<string, {
    witnessed_at_step: number;
    steps: { step: number; state: LifecycleState; action?: LifecycleAction }[];
  }>;
}

const load = () => readGzipJson<Witnesses>(LIFECYCLE_WITNESS_FIXTURE);

Deno.test("lifecycle witness fixture is not stale (model hash and verify arguments)", async () => {
  const { header } = await load();
  const now = await fixtureHeader(String(header.fslc_version), LIFECYCLE_SPEC);
  assertEquals(
    header.model_sha256,
    now.model_sha256,
    "spec/lifecycle.fsl changed: run deno task witnesses:gen",
  );
  assertEquals(header.verify_args, [...LIFECYCLE_WITNESS_ARGS]);
});

// The model's `reachable` properties (the witness must end in a state that satisfies its own).
const each = (f: (w: 0 | 1) => boolean) => WORKERS.every(f);
const some = (f: (w: 0 | 1) => boolean) => WORKERS.some(f);
const GOALS: Record<string, (s: LifecycleState) => boolean> = {
  R_day_end_then_running: (s) =>
    s.phase === "Running" && s.de_done && each((w) => s.l6[w] === "Active"),
  R_away_state: (s) => s.phase === "Away" && each((w) => s.l6[w] === "Stopped"),
  R_paused_state: (s) => s.phase === "Paused" && each((w) => s.l6[w] === "Stopped"),
  R_pause_resume_running: (s) =>
    s.phase === "Running" && s.ret_done && s.mode === "KPause" && s.trig &&
    each((w) => s.l6[w] === "Active"),
  R_pause_day_start: (s) =>
    s.phase === "S9" && s.mode === "KPause" && !s.ret && each((w) => s.l6[w] === "Active"),
  R_away_return_running: (s) =>
    s.phase === "Running" && s.ret_done && each((w) => s.l6[w] === "Active"),
  R_timeout_e4: (s) => s.phase === "E4" && s.to4,
  R_timeout_then_off: (s) => s.phase === "Off" && s.to4 && s.de_done,
  R_away_then_day_end: (s) =>
    s.phase === "E5" && each((w) => s.l6[w] === "Stopped" && s.last[w] === "LStopAway"),
  R_e3_absent_marked: (s) =>
    s.phase === "E5" && !s.to4 && some((w) => s.l6[w] === "Stopped" && s.last[w] !== "LStopDE"),
  R_e2_skips_stopped: (s) => s.phase === "E3" && some((w) => s.sr[w] && !s.nt[w]),
  R_s6_reported: (s) => s.phase === "S7" && some((w) => s.l6[w] === "Stopped" && s.done6[w]),
  R_handoff_consumed: (s) => s.phase === "S9" && s.de_done,
  R_rpend_kept_running: (s) => s.phase === "Running" && s.rpend && s.flag === "Prohibited",
  R_rollover_when_allowed: (s) => s.phase === "RollingOver" && s.flag === "Allowed",
  R_worker_rollover: (s) => some((w) => s.last[w] === "LRoll"),
  R_worker_wait: (s) => some((w) => s.last[w] === "LWait"),
  R_worker_can: (s) => some((w) => s.turn[w] === "Acting"),
};

Deno.test("every reachable witness replays through applyLifecycle, state by state", async () => {
  const { witnesses } = await load();
  assertEquals(Object.keys(witnesses).sort(), Object.keys(GOALS).sort());
  let steps = 0;
  let longest = 0;
  const used = new Set<string>();
  for (const [name, wit] of Object.entries(witnesses)) {
    const trace = wit.steps;
    assertEquals(trace[0].state, LIFECYCLE_INIT, `${name}: step 0 is the init state`);
    assertEquals(violatedInvariants(trace[0].state), [], name);
    let cur = trace[0].state;
    for (let i = 1; i < trace.length; i++) {
      const a = trace[i].action;
      assert(a, `${name} step ${i}: no action`);
      used.add(a.name);
      const got = applyLifecycle(cur, a);
      const label = `${name} step ${i} ${a.name} ${JSON.stringify(a.params)}`;
      assert(got.ok, `model accepts, code refuses (${got.ok ? "" : got.reason}): ${label}`);
      assertEquals(got.state, trace[i].state, `different state: ${label}`);
      assertEquals(violatedTransitions(cur, got.state), [], label);
      assertEquals(violatedInvariants(got.state), [], label);
      cur = got.state;
      steps++;
    }
    assert(GOALS[name](cur), `${name}: the final state does not satisfy the reachable property`);
    assertEquals(trace.length - 1, wit.witnessed_at_step, `${name}: length`);
    longest = Math.max(longest, trace.length - 1);
  }
  assert(longest >= 20, `longest witness is ${longest} steps`);
  console.log(
    `lifecycle witnesses: ${
      Object.keys(witnesses).length
    }, ${steps} steps replayed, longest ${longest}, ` +
      `${used.size} distinct operations`,
  );
});
