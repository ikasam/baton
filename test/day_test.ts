// The day end and away machines end to end (child 7, PR A): the CLI, the fake runtime, the fake
// task and gate stores. No bd. The step-level crash windows are in test/day_steps_test.ts.

import { assert, assertEquals } from "./deps.ts";
import { daySetup } from "./day_support.ts";
import { addTurn } from "./gate_flow_support.ts";
import { handleReceiveDone } from "../src/request/done.ts";
import type { LogEvent } from "../src/log/actions.ts";
import { r5Review } from "../src/report/metrics.ts";

Deno.test("a whole day end: an idle, a working and an absent worker, then off", async () => {
  const d = await daySetup();
  try {
    await d.addWorker("w1", "idle");
    await d.addWorker("w2", "working");
    await d.addWorker("w3", "absent");
    d.fake.add({ id: "t2", status: "InProgress", assignee: "w2", holder: "worker" });
    // w2 is in the middle of an action (a WORK on t2)
    const work = await d.workerNext("w2");
    assert(work.head.startsWith("ACTION WORK t2"), work.head);

    await d.receive("day_end", "turn-de", 1);
    assertEquals((await d.day()).phase, "E1");
    assertEquals(await d.lifecycle(), null); // RECEIVE began the machine; E1 writes the record
    await d.runStepNext("e1");
    const rec = (await d.lifecycle()).record as string;
    assertEquals((await d.lifecycle()).kinds, ["day_end"]);
    assertEquals((await d.day()).record, rec);

    // E2 notifies the idle worker only: w2 is working (not interrupted), w3 is absent
    await d.runStepNext("e2");
    assertEquals(d.runtime.notifies.filter((h) => h !== "h-o1"), ["h-w1"]);
    assertEquals((await d.day()).phase, "E3");

    // the notified worker reaches STOP under this record instance
    const stop = await d.workerNext("w1");
    assert(stop.head.startsWith("ACTION STOP day_end"), stop.head);
    const issued = (await d.log.actions()).get(stop.p.id)!;
    assertEquals((issued.input as { record: string }).record, rec);

    // E3 is the tick's: the orchestrator waits (it is not sent in a loop and not stopped)
    const wait = await d.next();
    assert(wait.head.startsWith("ACTION WAIT day:e3"), wait.head);
    await d.tick();
    assertEquals(await d.sessionState("w1"), "stopped"); // adapter stop, then marked
    assertEquals(await d.sessionState("w3"), "stopped"); // absent: marked at once
    assertEquals(await d.sessionState("w2"), "working"); // working: not interrupted, not marked
    assertEquals(d.runtime.stops, ["h-w1"]);
    assertEquals((await d.day()).phase, "E3");

    // w2 reports done, runs next and reaches STOP under the same record
    assertEquals((await d.done(work.p.id, "done")).code, 0);
    const stop2 = await d.workerNext("w2");
    assert(stop2.head.startsWith("ACTION STOP day_end"), stop2.head);
    d.runtime.states.set("h-w2", "idle");
    await d.tick();
    assertEquals(await d.sessionState("w2"), "stopped");
    assertEquals((await d.day()).phase, "E5");
    assertEquals(d.runtime.stops, ["h-w1", "h-w2"]);

    // E5-E8, each a RUN of the printed line; the stop never wedges the machine
    for (const s of ["e5", "e6", "e7", "e8"]) {
      assertEquals((await d.lifecycle()).kinds, ["day_end"]); // the record is active throughout
      await d.runStepNext(s);
    }
    assertEquals((await d.day()).phase, "Off");
    const after = await d.next();
    assert(after.head.startsWith("ACTION STOP day_end"), after.head);
    assertEquals(
      ((await d.log.actions()).get(after.p.id)!.input as { record: string }).record,
      rec,
    );

    // the effects
    assertEquals((await d.readJson("handoff.json")).items, []);
    const usage = (await Deno.readTextFile(`${d.stateDir}/usage-samples.jsonl`)).trim().split("\n");
    assertEquals(usage.length, 1);
    assertEquals(JSON.parse(usage[0]).known, false); // unknown stays unknown
    assertEquals((await d.readJson("trigger.json")).enabled, false);
    assertEquals((await d.readJson("trigger.json")).hook, "not_configured");
    assertEquals((await d.readJson("collector.json")).enabled, false);
    assertEquals((await d.execs("REPORT day_end ")).length, 1);
    assertEquals((await d.execs("REPORT day_end_unconfirmed")).length, 0); // no E4 on this path
  } finally {
    await d.cleanup();
  }
});

Deno.test("away is E1-E4 then the away phase: the trigger stays enabled and E5-E8 are not run", async () => {
  const d = await daySetup();
  try {
    await d.addWorker("w1", "idle");
    await d.receive("away", "turn-away", 1);
    await d.runStepNext("e1");
    assertEquals((await d.lifecycle()).kinds, ["away"]);
    await d.runStepNext("e2");
    assertEquals(d.runtime.notifies, ["h-w1"]);
    assert((await d.workerNext("w1")).head.startsWith("ACTION STOP away"));
    await d.tick();
    assertEquals(await d.sessionState("w1"), "stopped");
    assertEquals((await d.day()).phase, "Away");
    assertEquals(await d.readJson("trigger.json"), null); // never disabled
    assertEquals(await d.readJson("handoff.json"), null); // E6 skipped
    // the orchestrator's decisions are as today: stop away
    assert((await d.next()).head.startsWith("ACTION STOP away"));
    // a step of E5-E8 is not part of away
    const bad = await d.dayCli("e5");
    assertEquals(bad.code, 1);
    // CHANGED in child 7 PR B, on purpose: `return` no longer releases the record at once and
    // leaves the phase at away; it BEGINS the return machine (S2 releases the away record, S3-S6,
    // then running). The record is released by S2, not by the RECEIVE.
    await d.receive("return", "turn-back", 5);
    assertEquals((await d.day()).phase, "S2");
    assertEquals((await d.lifecycle()).kinds, ["away"]); // S2 has not run yet
    // S6: one worker per action (the resume), then the action that finishes it
    for (const s of ["s2", "s3", "s4", "s5", "s6", "s6"]) await d.runStepNext(s);
    assertEquals((await d.day()).phase, "Running");
    assertEquals(await d.lifecycle(), null);
    assertEquals(await d.sessionState("w1"), "resuming"); // S6 resumed it (the adapter's L6 record)
    assertEquals(d.runtime.resumes, ["w1"]);
    assert((await d.next()).head.startsWith("ACTION WAIT"));
  } finally {
    await d.cleanup();
  }
});

Deno.test("day end entered from away replaces the away record; E2 finds nobody to notify", async () => {
  const d = await daySetup();
  try {
    await d.addWorker("w1", "idle");
    await d.receive("away", "turn-away", 1);
    await d.runStepNext("e1");
    const awayRec = (await d.lifecycle()).record;
    await d.runStepNext("e2");
    await d.workerNext("w1");
    await d.tick();
    assertEquals((await d.day()).phase, "Away");
    // day_end from away: begin_day_end is legal there; E1 replaces `away` with `day_end`
    await d.receive("day_end", "turn-de", 6);
    assertEquals((await d.lifecycle()).kinds, ["away"]); // E1 has not run yet
    await d.runStepNext("e1");
    const lc = await d.lifecycle();
    assertEquals(lc.kinds, ["day_end"]);
    assert(lc.record !== awayRec); // a new record instance
    const notifiesBefore = d.runtime.notifies.length;
    await d.runStepNext("e2"); // w1 is stopped in L6: not notified
    assertEquals(d.runtime.notifies.length, notifiesBefore);
    await d.tick(); // E3: every worker is already stopped
    assertEquals((await d.day()).phase, "E5");
    for (const s of ["e5", "e6", "e7", "e8"]) await d.runStepNext(s);
    assertEquals((await d.day()).phase, "Off");
    // away is refused while the day end is active, and a quota entry would be untouched
    assertEquals((await d.readJson("trigger.json")).enabled, false);
  } finally {
    await d.cleanup();
  }
});

Deno.test("a quota entry is outside the machine: E1 keeps it, and the record is replaced around it", async () => {
  const d = await daySetup();
  try {
    await Deno.writeTextFile(`${d.stateDir}/lifecycle.json`, '{"kind":"quota","kinds":["quota"]}');
    await d.receive("away", "turn-away", 1);
    await d.runStepNext("e1");
    const lc = await d.lifecycle();
    assertEquals(lc.kinds, ["quota", "away"]);
    assert(typeof lc.record === "string");
    assertEquals(lc.kind, "quota"); // the legacy `kind` reader still sees the top priority
  } finally {
    await d.cleanup();
  }
});

Deno.test("E3 times out after 30 minutes on the injected clock: E4 reports, L6 is left alone, the handoff has the open items", async () => {
  const d = await daySetup();
  try {
    await d.addWorker("w1", "idle");
    await d.addWorker("w2", "working"); // never reaches STOP
    d.fake.add({ id: "t2", status: "InProgress", assignee: "w2", holder: "worker" });
    d.useClock();
    await d.receive("day_end", "turn-de", 1);
    await d.runStepNext("e1");
    await d.runStepNext("e2");
    const deadline = Date.parse((await d.day()).e3_deadline!);
    assert(deadline > d.clock.now.getTime());
    await d.workerNext("w1");
    await d.tick();
    assertEquals(await d.sessionState("w1"), "stopped");
    assertEquals((await d.day()).phase, "E3");
    // 29 minutes after E2 finished: still waiting
    d.clock.now = new Date(deadline - 60_000);
    d.clock.n = 0;
    await d.tick();
    assertEquals((await d.day()).phase, "E3");
    // past the deadline: E3 -> E4
    d.clock.now = new Date(deadline + 1000);
    d.clock.n = 0;
    await d.tick();
    const day = await d.day();
    assertEquals(day.phase, "E4");
    assertEquals(day.to4, true);
    await d.runStepNext("e4");
    assertEquals((await d.day()).unconfirmed, ["w2"]);
    assertEquals(await d.sessionState("w2"), "working"); // L6 stays: never `stopped`
    const rep = await d.execs("REPORT day_end_unconfirmed");
    assertEquals(rep.length, 1);
    await d.runStepNext("e5");
    await d.runStepNext("e6");
    const items = (await d.readJson("handoff.json")).items as { kind: string; ref: string }[];
    assertEquals(
      items.map((i) => `${i.kind}:${i.ref}`),
      ["held_task:t2", "unconfirmed_worker:w2"],
    );
    for (const i of (await d.readJson("handoff.json")).items) {
      assertEquals(i.consumed, false);
      assert(i.next_action.length > 0);
    }
    await d.runStepNext("e7");
    await d.runStepNext("e8");
    assertEquals((await d.day()).phase, "Off");
  } finally {
    await d.cleanup();
  }
});

Deno.test("E3 under tick: a worker whose stop fails never blocks the others; one REPORT; the machine stays", async () => {
  const d = await daySetup();
  try {
    await d.addWorker("w1", "idle");
    await d.addWorker("w2", "idle");
    await d.addWorker("w3", "absent");
    await d.receive("day_end", "turn-de", 1);
    await d.runStepNext("e1");
    await d.runStepNext("e2");
    await d.workerNext("w1");
    await d.workerNext("w2");
    d.runtime.stopFails.add("h-w1");
    await d.tick();
    assertEquals(await d.sessionState("w1"), "working"); // the stop failed: not marked
    assertEquals(await d.sessionState("w2"), "stopped"); // the next worker was still handled
    assertEquals(await d.sessionState("w3"), "stopped");
    assertEquals((await d.day()).phase, "E3");
    assertEquals(d.runtime.stopCalls.filter((h) => h === "h-w1").length, 2); // one retry
    assertEquals((await d.execs("REPORT day_step_failed e3")).length, 1);
    await d.tick(); // retried by the next tick: still failing, no second REPORT
    assertEquals((await d.execs("REPORT day_step_failed e3")).length, 1);
    d.runtime.stopFails.clear();
    await d.tick();
    assertEquals(await d.sessionState("w1"), "stopped");
    assertEquals((await d.day()).phase, "E5");
  } finally {
    await d.cleanup();
  }
});

Deno.test("the wedge test: under its OWN day_end record the orchestrator still gets E2-E8, never a STOP before off", async () => {
  const d = await daySetup();
  try {
    await d.receive("day_end", "turn-de", 1);
    const seen: string[] = [];
    for (let i = 0; i < 12; i++) {
      const r = await d.next();
      seen.push(r.head.replace("ACTION ", ""));
      if (r.head.startsWith("ACTION STOP")) break;
      if (r.head.startsWith("ACTION WAIT")) {
        await d.tick(); // E3 is the tick's
        continue;
      }
      assertEquals((await d.runLine(r.p)).code, 0);
    }
    assertEquals(seen, [
      "RUN day:e1",
      "RUN day:e2",
      "WAIT day:e3",
      "RUN day:e5",
      "RUN day:e6",
      "RUN day:e7",
      "RUN day:e8",
      "STOP day_end",
    ]);
  } finally {
    await d.cleanup();
  }
});

Deno.test("RECEIVE during the machine: the turn is received first, the open RUN is superseded, the step comes back", async () => {
  const d = await daySetup();
  try {
    await d.receive("day_end", "turn-de", 1);
    await d.runStepNext("e1");
    const r2 = await d.next();
    assert(r2.head.startsWith("ACTION RUN day:e2"));
    assertEquals((await d.next()).p.id, r2.p.id); // an unchanged open step is printed again
    await addTurn(d.stateDir, "turn-x", "o1", 9, "hash-x");
    const rx = await d.next();
    assert(rx.head.startsWith("ACTION RECEIVE turn-x"), rx.head);
    assertEquals((await d.log.actions()).get(r2.p.id)!.result, "superseded");
    assertEquals((await d.done(rx.p.id, "comment:t-1")).code, 0);
    const back = await d.next();
    assert(back.head.startsWith("ACTION RUN day:e2"), back.head);
    assert(back.p.id !== r2.p.id);
  } finally {
    await d.cleanup();
  }
});

Deno.test("a corrupt day.json degrades to a WAIT with the reason, even under an active stop; the steps refuse", async () => {
  const d = await daySetup();
  try {
    await Deno.writeTextFile(`${d.stateDir}/day.json`, "{not json");
    const r = await d.next();
    assert(r.head.startsWith("ACTION WAIT day_state_unreadable"), r.head);
    assert(r.errs.some((e) => e.includes("WARNING: the day state could not be read")));
    assertEquals((await d.execs("day_state")).length, 1);
    // never silently `running` while a stop is active, and never a failed `next`
    await Deno.writeTextFile(`${d.stateDir}/lifecycle.json`, '{"kinds":["day_end"]}');
    const r2 = await d.next();
    assert(r2.head.startsWith("ACTION WAIT day_state_unreadable"), r2.head);
    const bad = await d.dayCli("e1");
    assertEquals(bad.code, 1);
    assert(bad.errs.join().includes("day.json"));
    // tick does not crash and says why
    await d.tick();
    assert(d.h.lines.join().includes("unreadable"));
    // an object that is not a day state is just as bad
    await Deno.writeTextFile(`${d.stateDir}/day.json`, '{"version":1,"phase":"Nowhere"}');
    assert((await d.next()).head.startsWith("ACTION WAIT day_state_unreadable"));
  } finally {
    await d.cleanup();
  }
});

Deno.test("no day.json: running (legacy), the flows without a machine are unchanged", async () => {
  const d = await daySetup();
  try {
    assertEquals((await d.day()).phase, "Running");
    assert((await d.next()).head.startsWith("ACTION WAIT"));
    await Deno.writeTextFile(`${d.stateDir}/lifecycle.json`, '{"kinds":["day_end"]}');
    assert((await d.next()).head.startsWith("ACTION STOP day_end"));
  } finally {
    await d.cleanup();
  }
});

Deno.test("tick wakes an idle orchestrator for a pending step (read-only), never a stopped, retired or retiring one", async () => {
  for (const state of ["working", "stopped", "retired", "retiring"] as const) {
    const d = await daySetup();
    try {
      await d.registry.upsert({
        id: "o1",
        runtime: "fake",
        handle: "h-o1",
        cwd: "/work/project",
        env: {},
        model: "opus",
        agent_definition: "orchestrator",
        role: "orchestrator",
        state,
      });
      d.runtime.states.set("h-o1", "idle");
      await d.receive("day_end", "turn-de", 1);
      // the orchestrator's own turn ended: it is idle and the machine waits at E1
      const before = await Deno.readTextFile(`${d.stateDir}/actions.jsonl`);
      const dayBefore = await Deno.readTextFile(`${d.stateDir}/day.json`);
      await d.tick();
      const woken = d.runtime.notifies.includes("h-o1");
      assertEquals(woken, state === "working", state);
      if (woken) {
        // the delivery carries the snapshot `next` will record (R14): same function, no writes
        const delivery = (await d.events()).filter((e) => e.type === "delivery").at(-1);
        const nxt = await d.next();
        assert(nxt.head.startsWith("ACTION RUN day:e1"));
        const issued = (await d.log.actions()).get(nxt.p.id)!;
        assertEquals(delivery!.type === "delivery" && delivery!.input, issued.input);
        assertEquals((issued.input as { day: { phase: string } }).day.phase, "E1");
      }
      assertEquals(await Deno.readTextFile(`${d.stateDir}/day.json`), dayBefore);
      assert(before.length > 0);
    } finally {
      await d.cleanup();
    }
  }
});

Deno.test("tick never notifies a stopped, retired or retiring worker, and E2 never does either", async () => {
  for (const state of ["stopped", "retired", "retiring"] as const) {
    const d = await daySetup();
    try {
      await d.addWorker("w1", "idle", state);
      d.fake.add({ id: "t1", status: "Hooked", assignee: "w1", holder: "worker" });
      await d.tick(); // a CAN action exists: an ordinary worker would be woken
      assertEquals(d.runtime.notifies, [], `tick: ${state}`);
      await d.receive("day_end", "turn-de", 1);
      await d.runStepNext("e1");
      await d.runStepNext("e2");
      assertEquals(d.runtime.notifies.filter((h) => h === "h-w1"), [], `E2: ${state}`);
    } finally {
      await d.cleanup();
    }
  }
});

Deno.test("E3 is fail-closed on the port: without the lifecycle record no adapter stop is taken", async () => {
  const d = await daySetup();
  try {
    await d.addWorker("w1", "idle");
    await d.receive("day_end", "turn-de", 1);
    await d.runStepNext("e1");
    await d.runStepNext("e2");
    await d.workerNext("w1");
    await Deno.remove(`${d.stateDir}/lifecycle.json`); // the record vanished: stopk is false
    await d.tick();
    assertEquals(d.runtime.stopCalls, []);
    assertEquals(await d.sessionState("w1"), "working");
    assertEquals((await d.day()).phase, "E3");
  } finally {
    await d.cleanup();
  }
});

Deno.test("a begin the machine refuses still closes the RECEIVE, visibly, and records it", async () => {
  const d = await daySetup();
  try {
    await d.receive("day_end", "turn-de", 1);
    await d.runStepNext("e1");
    // away while day_end is active
    const r = await d.receive("away", "turn-away", 2);
    assert(r.lines.join("\n").includes("refused"), r.lines.join("\n"));
    const refused = (await d.execs("lifecycle away")).filter((e) => e.type === "exec" && !e.ok);
    assertEquals(refused.length, 1);
    // the machine was not touched
    assertEquals((await d.day()).mode, "KDayEnd");
    // and the next action is the step again, not an open RECEIVE
    assert((await d.next()).head.startsWith("ACTION RUN day:e2"));
  } finally {
    await d.cleanup();
  }
});

Deno.test("a conflicting retry of a RECEIVE that began the machine is refused naming the committed token", async () => {
  const d = await daySetup();
  try {
    // a crash after the begin and before the close of the action: the retry is another token
    await d.log.issue({
      id: "r1",
      role: "orchestrator",
      session: "o1",
      kind: "RECEIVE",
      detail: "t1",
      commands: [],
      accepts: [],
      input: {},
      refs: ["t1"],
    });
    const a = (await d.log.actions()).get("r1")!;
    const rd = {
      log: d.log,
      stateDir: d.stateDir,
      requestStore: () => {
        throw new Error("no store expected");
      },
      readFile: (p: string) => Deno.readTextFile(p),
    };
    assert((await handleReceiveDone(rd, a, "day_end", undefined)).ok);
    const bad = await handleReceiveDone(rd, a, "away", undefined);
    assert(!bad.ok && bad.error.includes("already began"), JSON.stringify(bad));
    assertEquals((await d.day()).mode, "KDayEnd");
    // the same token again is an idempotent retry
    const same = await handleReceiveDone(rd, a, "day_end", undefined);
    assert(same.ok && same.messages[0].includes("already in progress"));
  } finally {
    await d.cleanup();
  }
});

Deno.test("a failed step: the orchestrator WAITs (no loop of RUNs), tick retries it, one REPORT, and wakes the orchestrator once it passes", async () => {
  const d = await daySetup();
  try {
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
    d.runtime.states.set("h-o1", "idle");
    await d.receive("day_end", "turn-de", 1);
    await d.runStepNext("e1");
    await d.runStepNext("e2");
    await d.tick(); // E3 (no workers) completes
    assertEquals((await d.day()).phase, "E5");
    await d.runStepNext("e5");
    // an open action of another orchestrator session has no consumer in the handoff
    await d.log.issue({
      id: "open-merge",
      role: "orchestrator",
      session: "o2",
      task: "pr-1",
      kind: "MERGE",
      commands: [],
      accepts: ["ok", "failed"],
      input: {},
    });
    const run = await d.next();
    assert(run.head.startsWith("ACTION RUN day:e6"), run.head);
    const failed = await d.runLine(run.p);
    assertEquals(failed.code, 1);
    assertEquals((await d.day()).failed?.step, "e6");
    // the failed step is not issued again: a WAIT that names it (never a loop of RUNs)
    const wait = await d.next();
    assert(wait.head.startsWith("ACTION WAIT day:e6:failed"), wait.head);
    // the tick retries it (still failing: no second REPORT) and does not wake the orchestrator
    d.runtime.notifies.length = 0;
    await d.tick();
    assertEquals((await d.execs("REPORT day_step_failed e6")).length, 1);
    assertEquals((await d.day()).phase, "E6");
    assertEquals(d.runtime.notifies, []);
    // the thing is closed: the next tick completes E6 and wakes the idle orchestrator for E7
    await d.log.done("open-merge", "ok");
    await d.tick();
    assertEquals((await d.day()).phase, "E7");
    assertEquals((await d.day()).failed, null);
    assertEquals(d.runtime.notifies, ["h-o1"]);
    assertEquals((await d.execs("REPORT day_step_failed e6")).length, 1);
    assert((await d.next()).head.startsWith("ACTION RUN day:e7"));
  } finally {
    await d.cleanup();
  }
});

Deno.test("the report ignores day steps: a day end during a pending review is not a skipped review", () => {
  const at = (m: number) => new Date(Date.UTC(2026, 11, 2, 10, m)).toISOString();
  const issued = (
    id: string,
    m: number,
    kind: "RUN" | "RULE_REVIEW",
    commands: string[],
    detail?: string,
  ): LogEvent => ({
    type: "issued",
    id,
    role: "orchestrator",
    session: "o1",
    kind,
    ...(detail ? { detail } : {}),
    commands,
    accepts: [],
    input: null,
    issued_at: at(m),
  });
  const answer: LogEvent = {
    type: "receive_ref",
    action: "r",
    session: "o1",
    turn: "t",
    ref_kind: "answer",
    target: "g1",
    at: at(1),
  };
  const review = (): LogEvent[] => [
    issued("rr", 5, "RULE_REVIEW", [], "gate:g1"),
    { type: "done", id: "rr", done_at: at(6), result: "no_rule" },
  ];
  // a gate answered, the day end begins (E1's RUN), then the review is done
  const withDay: LogEvent[] = [
    answer,
    issued("run1", 3, "RUN", ["baton day e1 --record r1 --state-dir /s"]),
    ...review(),
  ];
  assertEquals(r5Review(withDay).skipped, []);
  assertEquals(r5Review(withDay).reviewed, ["gate:g1"]);
  // the same sequence with an ordinary RUN is still a skipped review
  const withOther: LogEvent[] = [
    answer,
    issued("run2", 3, "RUN", ["baton task start t1 --session w1"]),
    ...review(),
  ];
  assertEquals(r5Review(withOther).skipped, ["gate:g1"]);
  // and while the review is still pending, the day step is not "the next action"
  const pending: LogEvent[] = [answer, issued("run3", 3, "RUN", ["baton day e2 --record r1"])];
  assertEquals(r5Review(pending).skipped, []);
  assertEquals(r5Review(pending).pending, ["gate:g1"]);
});
