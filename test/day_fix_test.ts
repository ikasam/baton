// Regression tests of the day-end runtime review (stage A3): a failed E7 / E8 retried by a tick
// whose trigger is off, E3 never stopping a worker twice, the E3 end never wedging on its intent,
// E6 holding the tasks of every worker and failing closed on an unreadable open gate, the RECEIVE
// that began a machine, and the E3 stop eligibility under the current record instance. No bd.

import { assert, assertEquals } from "./deps.ts";
import { type D, daySetup } from "./day_support.ts";
import { runStep, type StepOutcome } from "../src/day/steps.ts";
import type { DayStepName } from "../src/day/state.ts";
import { type HandoffFile } from "../src/day/handoff.ts";
import { beginDay } from "../src/day/steps.ts";
import { handleReceiveDone } from "../src/request/done.ts";
import { ruleKey } from "../src/rules/key.ts";

const who = { session: "o1" };
const step = async (d: D, s: DayStepName, over: Parameters<D["deps"]>[0] = {}) =>
  await runStep(d.deps(over), s, who, {});
const okStep = (o: StepOutcome, why: string) =>
  assert(o.ok, `${why}: ${o.error ?? o.lines.join()}`);

async function beginDayEnd(d: D): Promise<string> {
  await d.receive("day_end", "turn-day_end", 1);
  return (await d.day()).record!;
}

async function idleOrchestrator(d: D) {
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
}

/** A day end with no worker, up to E7 (the machine is at E7). */
async function toE7(d: D) {
  const rec = await beginDayEnd(d);
  for (const s of ["e1", "e2", "e3", "e5", "e6"] as const) okStep(await step(d, s), s);
  assertEquals((await d.day()).phase, "E7");
  return rec;
}

// ---- (1) E7 / E8 under a tick whose trigger is off ----------------------------------------

Deno.test("E7 fails after the trigger was turned off: the tick retries it, then wakes the orchestrator for E8", async () => {
  const d = await daySetup();
  try {
    await idleOrchestrator(d);
    await toE7(d);
    await Deno.writeTextFile(
      `${d.stateDir}/hooks.json`,
      JSON.stringify({ collector_stop: ["stop-collector"] }),
    );
    const bad = await step(d, "e7", { runHook: () => Promise.resolve({ code: 3 }) });
    assert(!bad.ok && bad.error!.includes("exited 3"), bad.error);
    // E7 disabled the trigger FIRST: it is off, and the machine waits at a failed E7
    assertEquals((await d.readJson("trigger.json")).enabled, false);
    assertEquals((await d.day()).phase, "E7");
    assertEquals((await d.day()).failed?.step, "e7");
    assert((await d.next()).head.startsWith("ACTION WAIT day:e7:failed"));
    // a tick that still fails retries and reports nothing twice, and wakes nobody
    d.h.ctx.runHook = () => Promise.resolve({ code: 3 });
    d.runtime.notifies.length = 0;
    await d.tick();
    assert(d.h.lines.join().includes('"trigger":"disabled"'), d.h.lines.join());
    assertEquals((await d.day()).phase, "E7");
    assertEquals((await d.execs("REPORT day_step_failed e7")).length, 1);
    assertEquals(d.runtime.notifies, []);
    // the hook recovers: the next tick completes E7 and wakes the idle orchestrator for E8
    d.h.ctx.runHook = () => Promise.resolve({ code: 0 });
    await d.tick();
    assertEquals((await d.day()).phase, "E8");
    assertEquals((await d.day()).failed, null);
    assertEquals(d.runtime.notifies, ["h-o1"]);
    assertEquals((await d.readJson("collector.json")).hook, "ran");
    assert((await d.next()).head.startsWith("ACTION RUN day:e8"));
  } finally {
    await d.cleanup();
  }
});

Deno.test("E8 fails with the trigger off: the tick retries it and the machine goes off", async () => {
  const d = await daySetup();
  try {
    await idleOrchestrator(d);
    await toE7(d);
    okStep(await step(d, "e7"), "e7");
    assertEquals((await d.day()).phase, "E8");
    // E8 cannot read the handoff: it fails (a REPORT, the machine stays)
    const good = await Deno.readTextFile(`${d.stateDir}/handoff.json`);
    await Deno.writeTextFile(`${d.stateDir}/handoff.json`, "{broken");
    const bad = await step(d, "e8");
    assert(!bad.ok, bad.error);
    assertEquals((await d.day()).failed?.step, "e8");
    d.runtime.notifies.length = 0;
    await d.tick(); // still failing
    assertEquals((await d.day()).phase, "E8");
    assertEquals((await d.execs("REPORT day_step_failed e8")).length, 1);
    await Deno.writeTextFile(`${d.stateDir}/handoff.json`, good);
    await d.tick(); // the retry goes through, with the trigger off
    assertEquals((await d.day()).phase, "Off");
    assertEquals((await d.day()).de_done, true);
    assertEquals((await d.execs("REPORT day_end ")).length, 1);
  } finally {
    await d.cleanup();
  }
});

Deno.test("an orchestrator that ended between E7 and E8 is woken by a tick with the trigger off", async () => {
  const d = await daySetup();
  try {
    await idleOrchestrator(d);
    await toE7(d);
    okStep(await step(d, "e7"), "e7");
    assertEquals((await d.readJson("trigger.json")).enabled, false);
    d.runtime.notifies.length = 0;
    await d.tick();
    assertEquals(d.runtime.notifies, ["h-o1"]);
    assertEquals((await d.day()).phase, "E8"); // the wake is read-only
    // once the machine is off nobody is woken any more
    okStep(await step(d, "e8"), "e8");
    d.runtime.notifies.length = 0;
    await d.tick();
    assertEquals(d.runtime.notifies, []);
  } finally {
    await d.cleanup();
  }
});

// ---- (2) E3 never stops a worker twice ------------------------------------------------------

Deno.test("E3: an adapter whose stop succeeds but whose state stays idle for a while is stopped once", async () => {
  const d = await daySetup();
  try {
    await d.addWorker("w1", "idle");
    await beginDayEnd(d);
    okStep(await step(d, "e1"), "e1");
    okStep(await step(d, "e2"), "e2");
    await d.workerNext("w1");
    let exiting = false;
    let reads = 0;
    d.runtime.stop = (h: string) => {
      d.runtime.stopCalls.push(h);
      d.runtime.stops.push(h);
      exiting = true; // asynchronous exit: the state does not change yet
      return Promise.resolve();
    };
    d.runtime.state = (h: string) =>
      Promise.resolve(exiting && ++reads > 6 ? "absent" : d.runtime.states.get(h) ?? "absent");
    let passes = 0;
    while ((await d.day()).phase === "E3" && passes++ < 20) {
      okStep(await step(d, "e3"), `pass ${passes}`);
    }
    assert(passes > 2, `the exit was not immediate (${passes} passes)`);
    assertEquals((await d.day()).phase, "E5");
    assertEquals(d.runtime.stopCalls, ["h-w1"]);
    assertEquals(await d.sessionState("w1"), "stopped");
  } finally {
    await d.cleanup();
  }
});

Deno.test("E3: a worker stopped but never confirmed absent is not stopped again; the deadline ends the wait", async () => {
  const d = await daySetup();
  try {
    await d.addWorker("w1", "idle");
    await beginDayEnd(d);
    okStep(await step(d, "e1"), "e1");
    okStep(await step(d, "e2"), "e2");
    await d.workerNext("w1");
    d.runtime.stop = (h: string) => {
      d.runtime.stopCalls.push(h);
      return Promise.resolve(); // it never goes away
    };
    for (let n = 0; n < 4; n++) okStep(await step(d, "e3"), `pass ${n}`);
    assertEquals(d.runtime.stopCalls, ["h-w1"]);
    assertEquals((await d.day()).phase, "E3");
    assertEquals((await d.execs("REPORT day_step_failed e3")).length, 0);
    const deadline = Date.parse((await d.day()).e3_deadline!);
    okStep(await runStep(d.deps({ clock: () => new Date(deadline + 1) }), "e3", who), "timeout");
    assertEquals((await d.day()).phase, "E4");
    assertEquals(d.runtime.stopCalls, ["h-w1"]);
  } finally {
    await d.cleanup();
  }
});

// ---- (3) the E3 end never wedges on its intent ---------------------------------------------

Deno.test("E3 end: a committed timeout is finished as timeout once the straggler has stopped", async () => {
  const d = await daySetup();
  try {
    await d.addWorker("w1", "idle");
    const rec = await beginDayEnd(d);
    okStep(await step(d, "e1"), "e1");
    okStep(await step(d, "e2"), "e2");
    await d.workerNext("w1");
    // a pass past the deadline wrote `timeout` and crashed before the advance
    await d.log.exec({
      id: null,
      session: "tick",
      command: `day e3.end ${rec} intent`,
      ok: true,
      detail: "timeout",
    });
    // meanwhile the straggler was stopped: the next pass finds every worker stopped
    const out = await step(d, "e3");
    okStep(out, "e3");
    assertEquals(await d.sessionState("w1"), "stopped");
    assertEquals((await d.day()).phase, "E4");
    assertEquals((await d.day()).to4, true);
    assertEquals((await d.execs(`day e3.end ${rec} intent`)).length, 1);
    assertEquals((await d.execs("REPORT day_step_failed e3")).length, 0);
  } finally {
    await d.cleanup();
  }
});

Deno.test("E3 end: a committed complete is finished as complete even past the deadline", async () => {
  const d = await daySetup();
  try {
    await d.addWorker("w1", "working");
    const rec = await beginDayEnd(d);
    okStep(await step(d, "e1"), "e1");
    okStep(await step(d, "e2"), "e2");
    await d.log.exec({
      id: null,
      session: "tick",
      command: `day e3.end ${rec} intent`,
      ok: true,
      detail: "complete",
    });
    const deadline = Date.parse((await d.day()).e3_deadline!);
    const out = await runStep(d.deps({ clock: () => new Date(deadline + 1) }), "e3", who);
    okStep(out, "e3");
    assertEquals((await d.day()).phase, "E5");
    assertEquals((await d.day()).to4, false);
    assertEquals((await d.execs(`day e3.end ${rec} intent`)).length, 1);
  } finally {
    await d.cleanup();
  }
});

// ---- (4) E6 holds the tasks of every worker --------------------------------------------------

Deno.test("E6: the task held by a worker that crashed absent (marked stopped without a STOP) reaches the handoff", async () => {
  const d = await daySetup();
  try {
    await d.addWorker("w1", "absent"); // L6 working, the adapter says absent
    await beginDayEnd(d);
    for (const s of ["e1", "e2", "e3"] as const) okStep(await step(d, s), s);
    assertEquals(await d.sessionState("w1"), "stopped"); // marked, never confirmed by a STOP
    assertEquals((await d.day()).phase, "E5");
    okStep(await step(d, "e5"), "e5");
    const asked: string[][] = [];
    const heldTasks = (ws: string[]) => {
      asked.push(ws);
      return Promise.resolve(ws.includes("w1") ? [{ worker: "w1", task: "t-held" }] : []);
    };
    okStep(await step(d, "e6", { heldTasks }), "e6");
    assertEquals(asked, [["w1"]]);
    const h = await d.readJson("handoff.json") as HandoffFile;
    assertEquals(h.items.map((i) => i.id), ["held_task:t-held"]);
    assert(h.items[0].next_action.includes("Read the task"));
  } finally {
    await d.cleanup();
  }
});

// ---- (5) a RECEIVE that began the machine, crashed before its `lifecycle` exec ---------------

Deno.test("done: a RECEIVE whose begin wrote only `day begin` can only be finished as the same token", async () => {
  const d = await daySetup();
  try {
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
    // the begin ran (day.json and its `day begin ...` exec) and the process died before the
    // `lifecycle day_end` exec
    const begun = await beginDay({ stateDir: d.stateDir, log: d.log }, "day_end", {
      actionId: "r1",
      session: "o1",
    });
    assert(begun.ok);
    assertEquals((await d.execs("lifecycle")).length, 0);
    const rd = {
      log: d.log,
      stateDir: d.stateDir,
      requestStore: () => {
        throw new Error("no store expected");
      },
      readFile: (p: string) => Deno.readTextFile(p),
    };
    const bad = await handleReceiveDone(rd, a, "away", undefined);
    assert(!bad.ok && bad.error.includes("already began"), JSON.stringify(bad));
    assertEquals((await d.day()).mode, "KDayEnd");
    const other = await handleReceiveDone(rd, a, "other", undefined);
    assert(!other.ok && other.error.includes("already began"), JSON.stringify(other));
    const same = await handleReceiveDone(rd, a, "day_end", undefined);
    assert(same.ok && same.messages[0].includes("already in progress"), JSON.stringify(same));
  } finally {
    await d.cleanup();
  }
});

// ---- (6) E6 fails closed on an open gate it cannot read ------------------------------------

Deno.test("E6: an open gate task that does not read as a valid gate fails the step closed; nothing is dropped", async () => {
  const d = await daySetup();
  try {
    const { key_text } = await ruleKey("merge_approval", { pr: 7 });
    const o = await d.gates.open({
      action: "ASK-x",
      template: {
        decide: "Merge PR 7",
        why: "All checks passed",
        effects: ["Merge it", "Leave it"],
        recommend: { option: "approve", reason: "reviewed" },
        options: ["approve", "reject"],
        approval: true,
        kind: "merge_approval",
        key_text,
      },
    });
    assert(o.ok);
    await d.log.exec({ id: null, session: "o1", command: `gate open ${o.view.id}`, ok: true });
    d.gates.recs.get(o.view.id)!.tampered = true; // edited outside baton: open, but not valid
    await beginDayEnd(d);
    for (const s of ["e1", "e2", "e3", "e5"] as const) okStep(await step(d, s), s);
    // through the CLI's own gate reader
    const run = await d.next();
    assert(run.head.startsWith("ACTION RUN day:e6"), run.head);
    const failed = await d.runLine(run.p);
    assertEquals(failed.code, 1);
    assert(
      failed.errs.join("\n").includes(o.view.id) || failed.lines.join("\n").includes(o.view.id),
    );
    assertEquals(await d.readJson("handoff.json"), null);
    assertEquals((await d.day()).phase, "E6");
    assertEquals((await d.execs("REPORT day_step_failed e6")).length, 1);
    // the gate is intact again (or closed): the step goes on and the gate is handed off
    d.gates.recs.get(o.view.id)!.tampered = false;
    await d.tick(); // the tick retries the failed step
    assertEquals((await d.day()).phase, "E7");
    const h = await d.readJson("handoff.json") as HandoffFile;
    assertEquals(h.items.map((i) => i.id), [`open_gate:${o.view.id}`]);
  } finally {
    await d.cleanup();
  }
});

// ---- (7) E3 stop eligibility is a STOP under the CURRENT record -------------------------------

Deno.test("E3: a stale STOP of an earlier record instance does not make a worker stoppable", async () => {
  const d = await daySetup();
  try {
    await d.addWorker("w1", "idle");
    await d.log.issue({
      id: "old-stop",
      role: "worker",
      session: "w1",
      kind: "STOP",
      detail: "day_end",
      commands: [],
      accepts: ["none"],
      input: { record: "an-older-record" },
    });
    await d.log.done("old-stop", "none");
    const rec = await beginDayEnd(d);
    okStep(await step(d, "e1"), "e1");
    okStep(await step(d, "e2"), "e2");
    // idle, the last action is `STOP day_end`, but of the earlier instance: never stopped
    for (let n = 0; n < 3; n++) okStep(await step(d, "e3"), `pass ${n}`);
    assertEquals(d.runtime.stopCalls, []);
    assertEquals(await d.sessionState("w1"), "working");
    assertEquals((await d.day()).phase, "E3");
    // it pulls today's STOP: now it is stopped
    const w1 = await d.workerNext("w1");
    assert(w1.head.startsWith("ACTION STOP day_end"), w1.head);
    assertEquals(((await d.log.actions()).get(w1.p.id)!.input as { record: string }).record, rec);
    okStep(await step(d, "e3"), "e3");
    assertEquals(d.runtime.stopCalls, ["h-w1"]);
    assertEquals((await d.day()).phase, "E5");
  } finally {
    await d.cleanup();
  }
});
