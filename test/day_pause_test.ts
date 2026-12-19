// Pause and resume (bt-yjg): the day machine stops the workers WITHOUT a day boundary and brings
// them back. Model: spec/lifecycle.fsl `begin_pause` (E1-E4, E7, Paused) and `begin_resume`
// (S2-S6, S9, S10, running); a resume on another day is the model's `start` from Paused (S1...).

import { assert, assertEquals } from "./deps.ts";
import { daySetup } from "./day_support.ts";
import type { D } from "./day_support.ts";
import { nextAs, runToRunning } from "./day_start_support.ts";
import { sameLocalDay } from "../src/day/start.ts";
import { AuditStore } from "../src/audit/audit.ts";

/** A pause with one idle worker `w1`: RECEIVE, E1, E2, the worker's STOP, E3 (tick), E7. */
async function pauseOne(d: D, turn = "turn-pause", minute = 1) {
  await d.addWorker("w1", "idle");
  await d.receive("pause", turn, minute);
  assertEquals((await d.day()).phase, "E1");
  assertEquals((await d.day()).mode, "KPause");
  await d.runStepNext("e1");
  await d.runStepNext("e2");
  const stop = await d.workerNext("w1");
  assert(stop.head.startsWith("ACTION STOP away"), stop.head); // the workers cannot tell it from away
  await d.tick();
  // E5, E6 and E8 are skipped: E3 leaves for E7
  assertEquals((await d.day()).phase, "E7");
  await d.runStepNext("e7");
  assertEquals((await d.day()).phase, "Paused");
}

Deno.test("pause: E1-E4, E7, then Paused: trigger and collector off, no day end work, one checkpoint", async () => {
  const d = await daySetup();
  try {
    await pauseOne(d);
    assertEquals(await d.sessionState("w1"), "stopped");
    assertEquals((await d.readJson("trigger.json")).enabled, false);
    assertEquals((await d.readJson("collector.json")).enabled, false);
    // the `away` record is in force (a worker's STOP away), released only by the resume
    assertEquals((await d.lifecycle()).kinds, ["away"]);
    // a short checkpoint, and none of the day boundary: no handoff, no usage record, no day end report
    assertEquals((await d.execs("REPORT pause ")).length, 1);
    assertEquals(await d.readJson("handoff.json"), null);
    assertEquals((await d.execs("REPORT day_end")).length, 0);
    assertEquals(
      (await d.execs("day e5 ")).length + (await d.execs("day e6 ")).length +
        (await d.execs("day e8 ")).length,
      0,
    );
    assertEquals((await d.day()).de_done, false);
    // the steps of the day end that a pause never runs are refused
    const rec = (await d.day()).record!;
    for (const s of ["e5", "e6", "e8"]) {
      const out = await d.dayCli(s, "--record", rec);
      assert(out.code !== 0, `${s} must be refused in pause mode`);
    }
    assertEquals((await d.day()).phase, "Paused");
  } finally {
    await d.cleanup();
  }
});

Deno.test("return while a pause waits at E7 is refused: the away record stays in force (Codex review)", async () => {
  const d = await daySetup();
  try {
    await d.addWorker("w1", "idle");
    await d.receive("pause", "turn-pause", 1);
    await d.runStepNext("e1");
    await d.runStepNext("e2");
    await d.workerNext("w1");
    await d.tick();
    assertEquals((await d.day()).phase, "E7");
    const out = await d.receive("return", "turn-ret", 2);
    assert(out.lines.join("\n").includes("refused"), out.lines.join("\n"));
    assertEquals((await d.lifecycle()).kinds, ["away"]);
    // the pause still finishes
    await d.runStepNext("e7");
    assertEquals((await d.day()).phase, "Paused");
    assertEquals((await d.lifecycle()).kinds, ["away"]);
  } finally {
    await d.cleanup();
  }
});

Deno.test("resume on the day of the pause: S2-S6, S9, S10, then running (no S1, S7, S8, no day start work)", async () => {
  const d = await daySetup();
  try {
    d.useClock();
    await pauseOne(d);
    d.clock.now = new Date(d.clock.now.getTime() + 60_000);
    await d.receive("resume", "turn-resume", 5);
    const begun = await d.day();
    assertEquals(begun.phase, "S2");
    assertEquals(begun.ret, true);
    assertEquals(begun.mode, "KPause");
    const steps = await runToRunning(d, "o1");
    assertEquals(steps, ["s2", "s3", "s4", "s5", "s6", "s6", "s9", "s10"]);
    assertEquals(d.runtime.resumes, ["w1"]);
    assertEquals((await d.day()).ret_done, true);
    assertEquals(await d.lifecycle(), null);
    assertEquals((await d.readJson("trigger.json")).enabled, true);
    assertEquals((await d.readJson("collector.json")).enabled, true);
    assertEquals((await d.execs("REPORT resume ")).length, 1);
    assertEquals((await d.execs("REPORT resume_done ")).length, 1);
    // not a day start: no day start report, no handoff read, no S7 / S8
    assertEquals((await d.execs("REPORT day_start")).length, 0);
    assertEquals(await d.readJson("handoff.json"), null);
    assertEquals((await d.execs("day s7 ")).length + (await d.execs("day s8 ")).length, 0);
    // pause again after the resume
    d.runtime.states.set("h-w1", "idle");
    await d.receive("pause", "turn-pause2", 9);
    assertEquals((await d.day()).phase, "E1");
  } finally {
    await d.cleanup();
  }
});

Deno.test("resume on another day is a day start: refused for the old session, begun by a NEW session's first next (Paused -> S1)", async () => {
  const d = await daySetup();
  try {
    d.useClock();
    await pauseOne(d);
    // on the day of the pause a new session does not start a day: only `resume` ends the pause
    const same = await nextAs(d, "o3");
    assert(!same.head.startsWith("ACTION RUN day:"), same.head);
    assertEquals((await d.day()).phase, "Paused");
    d.clock.now = new Date(d.clock.now.getTime() + 3 * 86_400_000); // three days later
    // the session that ran the pause would be its own successor: its resume is refused, nothing starts
    const out = await d.receive("resume", "turn-next-day", 6);
    assert(out.lines.join("\n").includes("NEW"), out.lines.join("\n"));
    assertEquals((await d.day()).phase, "Paused");
    // the same session's own `next` does not start the day either (it was stopped by the pause)
    const old = await nextAs(d, "o1");
    assert(!old.head.startsWith("ACTION RUN day:s1"), old.head);
    assertEquals((await d.day()).phase, "Paused");
    // a NEW orchestrator session begins it: Paused -> S1, ret false
    const first = await nextAs(d, "o2");
    assert(first.head.startsWith("ACTION RUN day:s1"), first.head);
    const begun = await d.day();
    assertEquals(begun.phase, "S1");
    assertEquals(begun.ret, false);
    const steps = await runToRunning(d, "o2");
    assertEquals(steps.slice(0, 5), ["s1", "s2", "s3", "s4", "s5"]);
    for (const s of ["s7", "s8", "s9", "s10"]) assert(steps.includes(s), `${s} in ${steps}`);
    assertEquals(d.runtime.resumes, ["w1"]);
    assertEquals(await d.lifecycle(), null);
    assertEquals((await d.readJson("trigger.json")).enabled, true);
    assertEquals((await d.execs("REPORT day_start ")).length, 1);
  } finally {
    await d.cleanup();
  }
});

Deno.test("pause: a worker that never stops times out at E4 and the pause still ends in Paused", async () => {
  const d = await daySetup();
  try {
    await d.addWorker("w1", "idle");
    await d.addWorker("w2", "working"); // never reaches STOP
    d.useClock();
    await d.receive("pause", "turn-pause", 1);
    await d.runStepNext("e1");
    await d.runStepNext("e2");
    const deadline = Date.parse((await d.day()).e3_deadline!);
    await d.workerNext("w1");
    await d.tick();
    d.clock.now = new Date(deadline + 1000);
    d.clock.n = 0;
    await d.tick();
    assertEquals((await d.day()).phase, "E4");
    await d.runStepNext("e4");
    assertEquals((await d.day()).phase, "E7"); // not E5: a pause has no usage record or handoff
    assertEquals((await d.day()).unconfirmed, ["w2"]);
    await d.runStepNext("e7");
    assertEquals((await d.day()).phase, "Paused");
    assertEquals(await d.sessionState("w2"), "working"); // L6 stays: never `stopped`
    assertEquals(await d.readJson("handoff.json"), null);
    const rep = await d.execs("REPORT pause ");
    assertEquals(rep.length, 1);
    assert(rep[0].type === "exec" && rep[0].detail!.includes("w2"), JSON.stringify(rep));
  } finally {
    await d.cleanup();
  }
});

Deno.test("pause and resume are refused in the wrong phase, visibly; return does not end a pause", async () => {
  const d = await daySetup();
  try {
    await d.addWorker("w1", "idle");
    // resume while running
    const r0 = await d.receive("resume", "turn-r0", 1);
    assert(r0.lines.join("\n").includes("resume was refused"), r0.lines.join("\n"));
    assertEquals((await d.day()).phase, "Running");
    await d.receive("away", "turn-away", 2);
    await d.runStepNext("e1");
    await d.runStepNext("e2");
    await d.workerNext("w1");
    await d.tick();
    assertEquals((await d.day()).phase, "Away");
    // resume ends a pause, not an away; pause starts only from running
    const r1 = await d.receive("resume", "turn-r1", 3);
    assert(r1.lines.join("\n").includes("`return`"), r1.lines.join("\n"));
    const p1 = await d.receive("pause", "turn-p1", 4);
    assert(p1.lines.join("\n").includes("refused"), p1.lines.join("\n"));
    assertEquals((await d.day()).phase, "Away");
    // back to running, then a real pause
    await d.receive("return", "turn-back", 5);
    await runToRunning(d, "o1");
    d.runtime.states.set("h-w1", "idle");
    await d.receive("pause", "turn-pause", 6);
    await d.runStepNext("e1");
    await d.runStepNext("e2");
    await d.workerNext("w1");
    await d.tick();
    await d.runStepNext("e7");
    assertEquals((await d.day()).phase, "Paused");
    // return, away and day_end do not end a pause; the `away` record stays in force
    for (
      const [tok, key, min] of [["return", "turn-x1", 7], ["away", "turn-x2", 8], [
        "day_end",
        "turn-x3",
        9,
      ]] as const
    ) {
      const out = await d.receive(tok, key, min);
      assert(out.lines.join("\n").includes("refused"), `${tok}: ${out.lines.join("\n")}`);
      // the refusal says what to do: end the pause with the user's resume turn
      assert(out.lines.join("\n").includes("--result resume"), `${tok}: ${out.lines.join("\n")}`);
      assertEquals((await d.day()).phase, "Paused", tok);
      assertEquals((await d.lifecycle()).kinds, ["away"], tok);
    }
  } finally {
    await d.cleanup();
  }
});

Deno.test("a `/herdr-tab-orchestration 中断` turn listed in handledCommands is still received: it is reported as pause, then resume (not other)", async () => {
  const d = await daySetup();
  try {
    d.useClock();
    await Deno.writeTextFile(
      `${d.stateDir}/dispatch-policy.json`,
      '{"handledCommands":["/herdr-tab-orchestration"]}',
    );
    await d.addWorker("w1", "idle");
    // the audit record of a slash-command turn carries the precedent key (command, arg), nothing more
    const slash = async (key: string, minute: number, arg: string) => {
      await new AuditStore(d.stateDir).append([{
        type: "human_turn",
        key,
        session: "o1",
        at: new Date(Date.UTC(2026, 11, 1, 0, minute)).toISOString(),
        text_hash: `hash-${key}`,
        source: "user",
        request: null,
        command: "/herdr-tab-orchestration",
        arg,
      }]);
      const r = await d.next();
      assert(r.head.startsWith(`ACTION RECEIVE ${key}`), r.head);
      assert(r.p.accepts.includes("pause") && r.p.accepts.includes("resume"), r.head);
      return r;
    };
    const r1 = await slash("turn-slash-pause", 1, "中断");
    assertEquals((await d.done(r1.p.id, "pause")).code, 0);
    assertEquals((await d.day()).mode, "KPause");
    assertEquals((await d.day()).phase, "E1");
    await d.runStepNext("e1");
    await d.runStepNext("e2");
    await d.workerNext("w1");
    await d.tick();
    await d.runStepNext("e7");
    assertEquals((await d.day()).phase, "Paused");
    const r2 = await slash("turn-slash-resume", 5, "再開");
    assertEquals((await d.done(r2.p.id, "resume")).code, 0);
    assertEquals((await d.day()).phase, "S2");
    // no `other` was reported for either turn
    assertEquals((await d.execs("receive_other")).length, 0);
  } finally {
    await d.cleanup();
  }
});

Deno.test("sameLocalDay: the local calendar date; an unknown time is another day", () => {
  const noon = new Date(2026, 11, 19, 12, 0, 0);
  const later = new Date(2026, 11, 19, 23, 59, 0);
  const next = new Date(2026, 11, 20, 0, 1, 0);
  assert(sameLocalDay(noon.toISOString(), later.toISOString()));
  assert(!sameLocalDay(later.toISOString(), next.toISOString()));
  assert(!sameLocalDay(null, noon.toISOString()));
  assert(!sameLocalDay("not a time", noon.toISOString()));
});
