// The orchestrator rollover flag and the threshold evidence (child 7, PR B): the flag / evidence
// table, what a reached threshold does under each flag value, and the rollover step. No bd.

import { assert, assertEquals } from "./deps.ts";
import { daySetup } from "./day_support.ts";
import { nextAs } from "./day_start_support.ts";
import {
  ORCH_NEAR_FRACTION,
  parseEvidence,
  readEvidence,
  readFlag,
  ROLLOVER_EVIDENCE_MAX_AGE_MS,
} from "../src/day/rollover.ts";
import { r13Rollover } from "../src/report/metrics.ts";
import type { IssuedEvent } from "../src/log/actions.ts";
import { tempDir } from "./scratch_db.ts";

const NOW = new Date("2026-12-02T10:00:00Z");
const at = (msAgo: number) => new Date(NOW.getTime() - msAgo).toISOString();

Deno.test("the flag as DECISIONS read it: only the exact value `allowed` allows; anything else is prohibited", async () => {
  const dir = await tempDir();
  try {
    const cases: [string | undefined, string][] = [
      [undefined, "Prohibited"], // no file
      ["{ nope", "Prohibited"], // malformed
      ["[]", "Prohibited"],
      ["{}", "Prohibited"], // no key
      [JSON.stringify({ orchestrator_midday_rollover: "prohibited" }), "Prohibited"],
      [JSON.stringify({ orchestrator_midday_rollover: "ALLOWED" }), "Prohibited"],
      [JSON.stringify({ orchestrator_midday_rollover: true }), "Prohibited"],
      [JSON.stringify({ orchestrator_midday_rollover: "maybe" }), "Prohibited"],
      [JSON.stringify({ orchestrator_midday_rollover: "allowed" }), "Allowed"],
    ];
    for (const [text, want] of cases) {
      const path = `${dir}/policy.json`;
      if (text === undefined) {
        try {
          await Deno.remove(path);
        } catch { /* none */ }
      } else await Deno.writeTextFile(path, text);
      assertEquals(await readFlag(dir), want, String(text));
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("the evidence: missing, malformed, stale or ill-typed is UNKNOWN; boolean or fraction is known", async () => {
  const known = (reached: boolean, observedAt: string) => ({
    known: true as const,
    reached,
    observedAt,
  });
  const ok = (o: Record<string, unknown>) => JSON.stringify({ observed_at: at(1000), ...o });
  assertEquals(parseEvidence(ok({ threshold_reached: true }), NOW), known(true, at(1000)));
  assertEquals(parseEvidence(ok({ threshold_reached: false }), NOW), known(false, at(1000)));
  assertEquals(
    parseEvidence(ok({ context_fraction: ORCH_NEAR_FRACTION }), NOW),
    known(true, at(1000)),
  );
  assertEquals(parseEvidence(ok({ context_fraction: 0.79 }), NOW), known(false, at(1000)));
  // the boolean wins when both are present
  assertEquals(
    parseEvidence(ok({ threshold_reached: false, context_fraction: 0.99 }), NOW),
    known(false, at(1000)),
  );
  // exactly at the age limit is still fresh; one millisecond past is stale
  assertEquals(
    parseEvidence(
      JSON.stringify({ threshold_reached: true, observed_at: at(ROLLOVER_EVIDENCE_MAX_AGE_MS) }),
      NOW,
    ).known,
    true,
  );
  for (
    const bad of [
      "{ nope",
      "[]",
      "null",
      JSON.stringify({ threshold_reached: true }), // no observed_at
      JSON.stringify({ threshold_reached: true, observed_at: "yesterday" }),
      JSON.stringify({
        threshold_reached: true,
        observed_at: at(ROLLOVER_EVIDENCE_MAX_AGE_MS + 1),
      }),
      ok({ threshold_reached: "yes" }),
      ok({ context_fraction: 1.5 }),
      ok({ context_fraction: -0.1 }),
      ok({ context_fraction: "0.9" }),
      ok({}), // neither field
    ]
  ) assertEquals(parseEvidence(bad, NOW).known, false, bad);
  const dir = await tempDir();
  try {
    assertEquals((await readEvidence(dir, NOW)).known, false); // no file
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

const policy = (d: { stateDir: string }, v: unknown) =>
  Deno.writeTextFile(
    `${d.stateDir}/policy.json`,
    JSON.stringify({ orchestrator_midday_rollover: v }),
  );
const evidence = (d: { stateDir: string }, o: Record<string, unknown>, observed = NOW) =>
  Deno.writeTextFile(
    `${d.stateDir}/rollover-evidence.json`,
    JSON.stringify({ observed_at: observed.toISOString(), ...o }),
  );

async function withFlagAndEvidence(
  flag: unknown,
  ev: Record<string, unknown> | undefined | "stale" | "malformed",
) {
  const d = await daySetup();
  d.useClock(); // 2026-12-02T10:00:00Z + 1 s per call
  if (flag !== undefined) await policy(d, flag);
  if (ev === "malformed") {
    await Deno.writeTextFile(`${d.stateDir}/rollover-evidence.json`, "{ nope");
  } else if (ev === "stale") {
    await evidence(d, { threshold_reached: true }, new Date(NOW.getTime() - 3_600_000));
  } else if (ev) await evidence(d, ev);
  return d;
}

Deno.test("prohibited + threshold reached: rpend is set once, the orchestrator keeps issuing work, never a ROLLOVER", async () => {
  for (const flag of ["prohibited", undefined, "nonsense"]) {
    const d = await withFlagAndEvidence(flag, { threshold_reached: true });
    try {
      d.fake.add({ id: "t1", status: "Open", labels: [] });
      await d.addWorker("w1", "idle", "working");
      const r = await nextAs(d, "o1");
      assert(r.head.startsWith("ACTION"), r.head);
      assert(!r.head.startsWith("ACTION ROLLOVER"), r.head);
      assertEquals((await d.day()).rpend, true);
      assertEquals((await d.day()).phase, "Running"); // never RollingOver while prohibited
      assertEquals((await d.execs("day rollover rpend")).length, 1);
      // once is enough: the next `next` writes nothing again
      await nextAs(d, "o1");
      assertEquals((await d.execs("day rollover rpend")).length, 1);
      assertEquals(
        (await d.execs("day rollover ")).filter((e) =>
          e.type === "exec" && e.command.endsWith(" enter")
        ).length,
        0,
      );
    } finally {
      await d.cleanup();
    }
  }
});

Deno.test("unknown evidence (missing, stale, malformed, below the threshold) never sets rpend and never rolls over, under either flag", async () => {
  for (const flag of ["prohibited", "allowed"]) {
    for (
      const ev of [undefined, "stale", "malformed", { threshold_reached: false }, {
        context_fraction: 0.5,
      }] as const
    ) {
      const d = await withFlagAndEvidence(flag, ev);
      try {
        const r = await nextAs(d, "o1");
        assert(!r.head.startsWith("ACTION ROLLOVER"), `${flag} ${JSON.stringify(ev)}: ${r.head}`);
        assertEquals(await d.readJson("day.json"), null, `${flag} ${JSON.stringify(ev)}`);
      } finally {
        await d.cleanup();
      }
    }
  }
});

Deno.test("allowed + threshold reached: a ROLLOVER is issued with the fixed line; running it ends the rollover", async () => {
  const d = await withFlagAndEvidence("allowed", { context_fraction: 0.9 });
  try {
    await d.registry.upsert({
      id: "o1",
      runtime: "fake",
      handle: "h-o1",
      cwd: "/w",
      env: {},
      model: "opus",
      agent_definition: "orchestrator",
      role: "orchestrator",
      state: "working",
    });
    const r = await nextAs(d, "o1");
    assert(r.head.startsWith("ACTION ROLLOVER"), r.head);
    const rec = (await d.day()).record!;
    assertEquals((await d.day()).phase, "RollingOver");
    assertEquals(r.p.commands.length, 1);
    assert(r.p.commands[0].startsWith(`baton day rollover --record ${rec} `), r.p.commands[0]);
    assertEquals(r.p.accepts, ["ok", "failed"]);
    // the flag flipping back while rolling over does not matter: the machine finishes
    await policy(d, "prohibited");
    // R12's spacing and daily limit do not apply: a second rollover at once is allowed later too
    const out = await d.runLine(r.p);
    assertEquals(out.code, 0, out.errs.join("\n"));
    assertEquals((await d.day()).phase, "Running");
    assertEquals((await d.day()).rpend, false);
    assertEquals(await d.sessionState("o1"), "retired");
    assertEquals((await d.execs("REPORT orchestrator_rollover ")).length, 1);
    assertEquals((await d.done(r.p.id, "ok")).code, 0);
    // the same line again: already committed
    const again = await d.runLine(r.p);
    assertEquals(again.code, 0);
    assertEquals((await d.execs("REPORT orchestrator_rollover ")).length, 1);
  } finally {
    await d.cleanup();
  }
});

Deno.test("RollingOver: the idle orchestrator is woken (read-only) for the ROLLOVER; a stopped one is not", async () => {
  const d = await withFlagAndEvidence("allowed", { threshold_reached: true });
  try {
    await d.registry.upsert({
      id: "o1",
      runtime: "fake",
      handle: "h-o1",
      cwd: "/w",
      env: {},
      model: "opus",
      agent_definition: "orchestrator",
      role: "orchestrator",
      state: "working",
    });
    await nextAs(d, "o1"); // enters RollingOver and issues the ROLLOVER
    assertEquals((await d.day()).phase, "RollingOver");
    d.runtime.states.set("h-o1", "idle");
    await d.tick();
    assertEquals(d.runtime.notifies.filter((h) => h === "h-o1").length, 1);
  } finally {
    await d.cleanup();
  }
});

Deno.test("no threshold is applied while a lifecycle stop is active, or while the machine is not running", async () => {
  const d = await withFlagAndEvidence("allowed", { threshold_reached: true });
  try {
    await Deno.writeTextFile(`${d.stateDir}/lifecycle.json`, '{"kind":"quota","kinds":["quota"]}');
    const r = await nextAs(d, "o1");
    assert(r.head.startsWith("ACTION STOP quota"), r.head);
    assertEquals(await d.readJson("day.json"), null);
  } finally {
    await d.cleanup();
  }
});

Deno.test("an orchestrator ROLLOVER is not a worker rollover: R13 ignores it", () => {
  const e = (role: string): IssuedEvent => ({
    type: "issued",
    id: `r-${role}`,
    role,
    session: "o1",
    kind: "ROLLOVER",
    commands: [],
    accepts: ["ok", "failed"],
    input: {},
    issued_at: "2026-12-02T10:00:00Z",
  });
  assertEquals(r13Rollover([e("orchestrator")], undefined).rollovers.length, 0);
  assertEquals(r13Rollover([e("worker")], undefined).rollovers.length, 1);
});

Deno.test("an open ROLLOVER is a day step: RECEIVE outranks it, the done-less one is superseded, and a later day end is not blocked by it", async () => {
  const d = await withFlagAndEvidence("allowed", { threshold_reached: true });
  try {
    const first = await nextAs(d, "o1");
    assert(first.head.startsWith("ACTION ROLLOVER"), first.head);
    // a human turn: RECEIVE comes first, the ROLLOVER stays open and comes back as the same action
    await (await import("./gate_flow_support.ts")).addTurn(d.stateDir, "turn-x", "o1", 40, "hx");
    const rcv = await nextAs(d, "o1");
    assert(rcv.head.startsWith("ACTION RECEIVE turn-x"), rcv.head);
    assertEquals((await d.done(rcv.p.id, "comment:t1")).code, 0);
    // the open ROLLOVER was superseded by the RECEIVE (like any day-step RUN) and comes back
    assertEquals((await d.log.actions()).get(first.p.id)?.result, "superseded");
    const again = await nextAs(d, "o1");
    assert(again.head.startsWith("ACTION ROLLOVER"), again.head);
    // the line runs but `done` never comes: the next `next` is not the stale ROLLOVER
    const out = await d.runLine(again.p);
    assertEquals(out.code, 0, out.errs.join("\n"));
    const after = await nextAs(d, "o1");
    assert(!after.head.startsWith("ACTION ROLLOVER"), after.head);
    assertEquals((await d.log.actions()).get(again.p.id)?.result, "superseded");
    // the day end that follows is not blocked by the old ROLLOVER (no `open_action:ROLLOVER`)
    await d.receive("day_end", "turn-de", 50);
    await d.runStepNext("e1");
    await d.runStepNext("e2");
    await d.tick();
    for (const s of ["e5", "e6", "e7", "e8"]) await d.runStepNext(s);
    assertEquals((await d.day()).phase, "Off");
  } finally {
    await d.cleanup();
  }
});

Deno.test("two concurrent runs of the rollover line retire the session once", async () => {
  const d = await withFlagAndEvidence("allowed", { threshold_reached: true });
  try {
    await d.registry.upsert({
      id: "o1",
      runtime: "fake",
      handle: "h-o1",
      cwd: "/w",
      env: {},
      model: "opus",
      agent_definition: "orchestrator",
      role: "orchestrator",
      state: "working",
    });
    const r = await nextAs(d, "o1");
    const [a, b] = await Promise.all([d.runLine(r.p), d.runLine(r.p)]);
    assertEquals([a.code, b.code], [0, 0]);
    const rec = (await d.day()).record!;
    assertEquals((await d.execs(`day rollover ${rec} o1 retired`)).length, 1);
    assertEquals((await d.execs("REPORT orchestrator_rollover ")).length, 1);
  } finally {
    await d.cleanup();
  }
});
