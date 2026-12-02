// The day start and the return end to end (child 7, PR B): the CLI, the fake runtime, the fake task
// and gate stores. No bd (the real-bd cycle is test/day_start_bd_test.ts). The step-level crash and
// retry windows are in test/day_start_steps_test.ts, the flag and the evidence in
// test/rollover_test.ts.

import { assert, assertEquals } from "./deps.ts";
import { daySetup } from "./day_support.ts";
import { dayEnd, nextAs, runAs, runToRunning } from "./day_start_support.ts";
import { CONSUMERS, type HandoffFile, writeHandoff } from "../src/day/handoff.ts";
import { addTurn } from "./gate_flow_support.ts";
import { sampleTemplate } from "./gate_support.ts";

const ALL_KINDS = Object.keys(CONSUMERS).sort();

Deno.test("entry: a NEW session's first next begins S1; the session that ran the day end gets the stop", async () => {
  const d = await daySetup();
  try {
    await dayEnd(d);
    // the orchestrator that ran the day end (o1) pulls again: the ordinary decision, not a day start
    const old = await d.next();
    assert(old.head.startsWith("ACTION STOP day_end"), old.head);
    assertEquals((await d.day()).phase, "Off");
    assertEquals((await d.execs("day begin start")).length, 0);
    // a new session: its first next begins the day start
    const first = await nextAs(d, "o2");
    assert(first.head.startsWith("ACTION RUN day:s1"), first.head);
    assertEquals((await d.day()).phase, "S1");
    assertEquals((await d.day()).orch, "o2");
    assertEquals((await d.execs("day begin start")).length, 1);
    // the same session again while the step is open: the same RUN, no second begin
    const again = await nextAs(d, "o2");
    assertEquals(again.p.id, first.p.id);
    assertEquals((await d.execs("day begin start")).length, 1);
    // the old session still gets the stop-or-step view of the machine, not a second begin
    const o1 = await d.next();
    assert(o1.head.startsWith("ACTION RUN day:s1"), o1.head);
    assertEquals((await d.execs("day begin start")).length, 1);
  } finally {
    await d.cleanup();
  }
});

Deno.test("entry: two concurrent first next calls of a new session begin ONE day start", async () => {
  const d = await daySetup();
  try {
    await dayEnd(d);
    const [a, b] = await Promise.all([nextAs(d, "o2"), nextAs(d, "o2")]);
    assert(a.head.startsWith("ACTION RUN day:s1") && b.head.startsWith("ACTION RUN day:s1"));
    assertEquals((await d.execs("day begin start")).length, 1);
    assertEquals((await d.day()).phase, "S1");
  } finally {
    await d.cleanup();
  }
});

Deno.test("entry: a fresh state dir has no day.json and stays running (legacy); no day start is begun", async () => {
  const d = await daySetup();
  try {
    const r = await nextAs(d, "o9");
    assert(r.head.startsWith("ACTION WAIT"), r.head);
    assertEquals(await d.readJson("day.json"), null);
    assertEquals((await d.execs("day begin")).length, 0);
  } finally {
    await d.cleanup();
  }
});

Deno.test("a whole day: a day end with workers, then a day start with one handoff item of EVERY kind", async () => {
  const d = await daySetup();
  try {
    d.useClock();
    await d.addWorker("w1", "idle");
    await d.addWorker("w2", "working"); // never reaches STOP: E3 times out, w2 stays unconfirmed
    d.fake.add({ id: "t2", status: "InProgress", assignee: "w2", holder: "worker" });
    // o1 is a registered orchestrator with a handle (the predecessor)
    await d.registry.upsert({
      id: "o1",
      runtime: "fake",
      handle: "h-o1",
      cwd: "/work/project",
      env: {},
      model: "opus",
      agent_definition: "orchestrator",
      role: "orchestrator",
      state: "working",
    });
    d.runtime.states.set("h-o1", "working");

    // the orchestrator's threshold is reached while the flag is prohibited: rpend is set (S7 later)
    await Deno.writeTextFile(
      `${d.stateDir}/rollover-evidence.json`,
      JSON.stringify({ threshold_reached: true, observed_at: d.clock.now.toISOString() }),
    );
    const before = await d.next();
    assert(before.head.startsWith("ACTION WAIT"), before.head); // dispatch never stops
    assertEquals((await d.day()).rpend, true);

    // things that are open at the day end (the E6 scan finds them)
    await d.scene("scene-1", "kind_a", { f: "x" }, ["A", "B"]);
    await d.log.gateClosed({
      gate: "g-9",
      session: "o9",
      token: "A",
      actor: "user",
      source: "baton",
    });
    await d.log.receiveOther({ action: "a-oth", session: "o9", turn: "turn-q" });
    for (
      const [id, kind, detail] of [
        ["a-ask", "ASK", "turn-q"],
        ["a-judge", "WORK", "judge"],
        ["a-recv", "RECEIVE", "turn-r"],
        ["a-disp", "DISPATCH", "w9"],
      ] as const
    ) {
      await d.log.issue({
        id,
        role: "orchestrator",
        session: "o9",
        task: kind === "WORK" ? "scene-j" : "t9",
        kind,
        detail,
        commands: [],
        accepts: ["ok"],
        input: {},
      });
    }

    // the day end: w1 stops, w2 never does (the timeout), the handoff is written by E6
    await d.receive("day_end", "turn-de", 1);
    await d.runStepNext("e1");
    await d.runStepNext("e2");
    const deadline = Date.parse((await d.day()).e3_deadline!);
    await d.workerNext("w1");
    await d.tick();
    d.clock.now = new Date(deadline + 1000);
    d.clock.n = 0;
    await d.tick();
    assertEquals((await d.day()).phase, "E4");
    for (const s of ["e4", "e5", "e6", "e7", "e8"]) await d.runStepNext(s);
    assertEquals((await d.day()).phase, "Off");
    assertEquals(await d.sessionState("w1"), "stopped");
    assertEquals(await d.sessionState("w2"), "working");

    // E6 found ten kinds; the eleventh (an open gate) is added as an earlier day end would have:
    // the gate is in the (fake) gate store, which S8 always reads
    const g = await d.gates.open({ action: "ask-1", template: await sampleTemplate() });
    assert(g.ok && g.view.id === "g-1");
    const h = await d.readJson("handoff.json") as HandoffFile;
    h.items.push({
      id: "open_gate:g-1",
      kind: "open_gate",
      ref: "g-1",
      next_action: CONSUMERS.open_gate,
      consumed: false,
    });
    await writeHandoff(d.stateDir, h);
    assertEquals([...new Set(h.items.map((i) => i.kind))].sort(), ALL_KINDS);
    // two of the open things get closed meanwhile: their items must read resolved
    await d.log.done("a-judge", "A");
    await d.log.done("a-disp", "ok");

    // ---- the day start, by a NEW session ----
    d.clock.now = new Date(deadline + 3_600_000);
    d.clock.n = 0;
    await runAs(d, "o2", "s1");
    assertEquals((await d.readJson("sessions.json")).sessions.o2.role, "orchestrator");
    assertEquals((await d.readJson("sessions.json")).sessions.o2.state, "working");
    await runAs(d, "o2", "s2");
    assertEquals(await d.lifecycle(), null); // the day_end record is released
    await runAs(d, "o2", "s3");
    d.timed.wakeDue = ["t-wake"];
    d.timed.overdue = ["t-late", "t-later"];
    await runAs(d, "o2", "s4");
    const listed = (await d.execs("day s4 "))[1];
    assert(listed.type === "exec" && listed.detail!.includes("t-wake"));
    await runAs(d, "o2", "s5");
    // S6: one worker per action; w1 is resumed, w2 (unconfirmed, L6 `working`) never is
    await runAs(d, "o2", "s6");
    assertEquals(d.runtime.resumes, ["w1"]);
    await runAs(d, "o2", "s6");
    assertEquals((await d.day()).phase, "S7");
    await runAs(d, "o2", "s7");
    assertEquals(await d.sessionState("o1"), "retired"); // the predecessor orchestrator
    assertEquals((await d.day()).rpend, false);
    // S8: S9 is not reachable until every item is consumed
    assertEquals((await d.day()).phase, "S8");
    const early = await d.dayCli("s9", "--record", (await d.day()).record!);
    assertEquals(early.code, 1);
    assertEquals((await d.day()).phase, "S8");
    let consumed = 0;
    for (;;) {
      const r = await nextAs(d, "o2");
      assert(r.head.startsWith("ACTION RUN day:s8"), r.head);
      const out = await d.runLine(r.p);
      assertEquals(out.code, 0, out.errs.join("\n"));
      if ((await d.day()).phase !== "S8") break;
      consumed++;
    }
    assertEquals(consumed, ALL_KINDS.length + 1 - 1); // one run per item, then the run that ends S8
    await runAs(d, "o2", "s9");
    await runAs(d, "o2", "s10");
    assertEquals((await d.day()).phase, "Running");

    // every item is consumed, with its verdict; nothing was dropped
    const done = await d.readJson("handoff.json") as HandoffFile;
    assertEquals(done.items.length, 11);
    const verdicts = Object.fromEntries(done.items.map((i) => [i.id, i.consumed && i.outcome]));
    assertEquals(verdicts, {
      "held_task:t2": "open",
      "open_ask:a-ask": "open",
      "open_dispatch:a-disp": "resolved",
      "open_gate:g-1": "open", // the real gate store says the gate still waits for the user
      "open_judge:a-judge": "resolved",
      "open_receive:a-recv": "open",
      "pending_other:turn-q": "open",
      "pending_review:gate:g-9": "open",
      "pending_rollover:orchestrator": "resolved",
      "unconfirmed_worker:w2": "resolved", // running: treated as working
      "unrouted_scene:scene-1": "open",
    });
    // the effects of the whole start
    assertEquals((await d.readJson("trigger.json")).enabled, true);
    assertEquals((await d.readJson("trigger.json")).hook, "not_configured");
    assertEquals((await d.readJson("collector.json")).enabled, true);
    assertEquals((await d.execs("REPORT day_start ")).length, 1);
    const usage = (await Deno.readTextFile(`${d.stateDir}/usage-samples.jsonl`)).trim().split("\n");
    assertEquals(usage.length, 2); // E5 and S5
    assertEquals(JSON.parse(usage[1]).phase, "day_start");
    assertEquals(await d.sessionState("w1"), "resuming");
    assertEquals(await d.sessionState("w2"), "working");
    assertEquals((await d.day()).handoff.consumed, 11);
    // the machine is running: the ordinary decisions
    assert((await nextAs(d, "o2")).head.startsWith("ACTION"), "next works after the start");
  } finally {
    await d.cleanup();
  }
});

Deno.test("away -> return -> away again; day end entered from away, then a day start", async () => {
  const d = await daySetup();
  try {
    await d.addWorker("w1", "idle");
    // away: E1-E4
    await d.receive("away", "turn-away", 1);
    await d.runStepNext("e1");
    await d.runStepNext("e2");
    await d.workerNext("w1");
    await d.tick();
    assertEquals((await d.day()).phase, "Away");
    assertEquals(await d.sessionState("w1"), "stopped");
    // return: S2, S3-S6, then running (never S1 / S7-S10)
    await d.receive("return", "turn-back", 5);
    assertEquals((await d.day()).phase, "S2");
    assertEquals((await d.day()).ret, true);
    const steps = await runToRunning(d, "o1");
    assertEquals(steps, ["s2", "s3", "s4", "s5", "s6", "s6"]);
    assertEquals((await d.day()).ret_done, true);
    assertEquals(await d.lifecycle(), null);
    assertEquals(d.runtime.resumes, ["w1"]);
    assertEquals((await d.execs("REPORT return ")).length, 1);
    assertEquals(await d.readJson("handoff.json"), null); // the return never reads the handoff
    // away again after a completed return
    d.runtime.states.set("h-w1", "idle");
    await d.receive("away", "turn-away2", 9);
    assertEquals((await d.day()).phase, "E1");
    await d.runStepNext("e1");
    await d.runStepNext("e2");
    await d.workerNext("w1");
    await d.tick();
    assertEquals((await d.day()).phase, "Away");
    // day end entered from away, then a day start by a new session
    await d.receive("day_end", "turn-de", 12);
    await d.runStepNext("e1");
    await d.runStepNext("e2");
    await d.tick();
    for (const s of ["e5", "e6", "e7", "e8"]) await d.runStepNext(s);
    assertEquals((await d.day()).phase, "Off");
    const start = await runToRunning(d, "o2");
    assertEquals(start.slice(0, 5), ["s1", "s2", "s3", "s4", "s5"]);
    assertEquals(start.at(-1), "s10");
    assertEquals(await d.sessionState("w1"), "resuming");
    assertEquals((await d.readJson("trigger.json")).enabled, true);
  } finally {
    await d.cleanup();
  }
});

Deno.test("RECEIVE during the day start and the return: the turn is received first, the step comes back", async () => {
  const d = await daySetup();
  try {
    await dayEnd(d);
    const s1 = await nextAs(d, "o2");
    assert(s1.head.startsWith("ACTION RUN day:s1"));
    await addTurn(d.stateDir, "turn-mid", "o2", 30, "hash-mid");
    const rcv = await nextAs(d, "o2");
    assert(rcv.head.startsWith("ACTION RECEIVE turn-mid"), rcv.head);
    assertEquals((await d.done(rcv.p.id, "comment:x")).code, 0);
    const back = await nextAs(d, "o2");
    assert(back.head.startsWith("ACTION RUN day:s1"), back.head);
    assertEquals((await d.day()).phase, "S1");
    // a `return` token during a day start is refused visibly, the machine is not disturbed
    await addTurn(d.stateDir, "turn-ret", "o2", 31, "hash-ret");
    const r2 = await nextAs(d, "o2");
    assert(r2.head.startsWith("ACTION RECEIVE turn-ret"), r2.head);
    const done = await d.done(r2.p.id, "return");
    assertEquals(done.code, 0);
    assert(done.lines.join("\n").includes("refused"), done.lines.join("\n"));
    assertEquals((await d.day()).phase, "S1");
  } finally {
    await d.cleanup();
  }
});

Deno.test("a corrupt day.json at the day start: a WAIT with the reason; the steps refuse; no begin", async () => {
  const d = await daySetup();
  try {
    await dayEnd(d);
    await Deno.writeTextFile(`${d.stateDir}/day.json`, "{ not json");
    const r = await nextAs(d, "o2");
    assert(r.head.startsWith("ACTION WAIT day_state_unreadable"), r.head);
    assertEquals((await d.execs("day begin start")).length, 0);
    const out = await d.dayCli("s1");
    assertEquals(out.code, 1);
  } finally {
    await d.cleanup();
  }
});
