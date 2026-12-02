// The steps of the day end one by one (child 7, PR A): every step's retry and crash windows (the
// intent written and the effect lost; the effect done and the advance lost; two concurrent runs; a
// conflicting retry), the projection onto the verified port, the handoff table. No bd.

import { assert, assertEquals } from "./deps.ts";
import { type D, daySetup } from "./day_support.ts";
import { textHash } from "../src/audit/hash.ts";
import { replaceMachineRecord } from "../src/request/lifecycle_write.ts";
import { runStep, type StepOutcome } from "../src/day/steps.ts";
import type { DayStepName } from "../src/day/state.ts";
import {
  buildItems,
  CONSUMERS,
  type HandoffFile,
  isDayStepAction,
  mergeHandoff,
  scanOpenThings,
  writeHandoff,
} from "../src/day/handoff.ts";
import {
  allStopped,
  type DayFacts,
  legalAll,
  legalPhase,
  legalTimeout,
  legalWorker,
  projectPair,
  type WorkerFact,
} from "../src/day/projection.ts";
import { defaultDay } from "../src/day/state.ts";
import { applyLifecycle } from "../src/core/lifecycle.ts";
import { writeSwitch } from "../src/day/trigger.ts";

const who = { session: "o1" };
const step = async (d: D, s: DayStepName, over: Parameters<D["deps"]>[0] = {}, record?: string) =>
  await runStep(d.deps(over), s, who, { record });

/** Begin a day end (RECEIVE) and return the record id; the machine is at E1. */
async function beginDayEnd(d: D, kind: "day_end" | "away" = "day_end"): Promise<string> {
  await d.receive(kind, `turn-${kind}`, 1);
  return (await d.day()).record!;
}

const okStep = (o: StepOutcome, why: string) =>
  assert(o.ok, `${why}: ${o.error ?? o.lines.join()}`);

// ---- E1 ------------------------------------------------------------------------------------

Deno.test("E1: intent written and the effect lost -> the retry writes the record once, one intent", async () => {
  const d = await daySetup();
  try {
    const rec = await beginDayEnd(d);
    await d.log.exec({
      id: null,
      session: "o1",
      command: `day e1 ${rec} intent`,
      ok: true,
      detail: "kind=day_end",
    });
    okStep(await step(d, "e1"), "retry");
    assertEquals((await d.execs(`day e1 ${rec} intent`)).length, 1);
    assertEquals((await d.lifecycle()).record, rec);
    assertEquals((await d.day()).phase, "E2");
  } finally {
    await d.cleanup();
  }
});

Deno.test("E1: effect done and the advance lost -> the retry only advances", async () => {
  const d = await daySetup();
  try {
    const rec = await beginDayEnd(d);
    await replaceMachineRecord(d.stateDir, "day_end", rec);
    const before = await Deno.readTextFile(`${d.stateDir}/lifecycle.json`);
    okStep(await step(d, "e1"), "retry");
    assertEquals(await Deno.readTextFile(`${d.stateDir}/lifecycle.json`), before);
    assertEquals((await d.day()).phase, "E2");
  } finally {
    await d.cleanup();
  }
});

Deno.test("E1: a conflicting retry is refused naming the committed intent", async () => {
  const d = await daySetup();
  try {
    const rec = await beginDayEnd(d);
    await d.log.exec({
      id: null,
      session: "o1",
      command: `day e1 ${rec} intent`,
      ok: true,
      detail: "kind=away",
    });
    const out = await step(d, "e1");
    assert(!out.ok);
    assert(out.error!.includes("already committed") && out.error!.includes("kind=away"), out.error);
    assertEquals((await d.day()).phase, "E1");
    assertEquals(await d.lifecycle(), null);
  } finally {
    await d.cleanup();
  }
});

Deno.test("a step command: another record is refused naming the current one; a passed step is committed; a future one is refused", async () => {
  const d = await daySetup();
  try {
    const rec = await beginDayEnd(d);
    const wrong = await step(d, "e1", {}, "00000000-0000-0000-0000-000000000000");
    assert(!wrong.ok && wrong.error!.includes(rec), wrong.error);
    okStep(await step(d, "e1", {}, rec), "e1");
    const again = await step(d, "e1", {}, rec);
    assert(again.ok && again.already === true && again.lines[0].includes("already committed"));
    const future = await step(d, "e5", {}, rec);
    assert(!future.ok && future.error!.includes("not E5"), future.error);
    // nothing was written by the refused and the repeated runs
    assertEquals((await d.execs(`day e1 ${rec} intent`)).length, 1);
    assertEquals((await d.day()).phase, "E2");
  } finally {
    await d.cleanup();
  }
});

// ---- E2 ------------------------------------------------------------------------------------

Deno.test("E2: a notify delivered whose record was lost is never sent again", async () => {
  const d = await daySetup();
  try {
    await d.addWorker("w1", "idle");
    const rec = await beginDayEnd(d);
    okStep(await step(d, "e1"), "e1");
    await d.log.exec({
      id: null,
      session: "o1",
      command: `day e2 ${rec} w1 intent`,
      ok: true,
      detail: "kind=day_end",
    });
    await d.log.delivery({
      id: "dl-1",
      session: "w1",
      channel: "notify",
      text_hash: "h",
      delivered_at: new Date().toISOString(),
      decision_key: await textHash(`day_e2|${rec}|w1`),
    });
    okStep(await step(d, "e2"), "retry");
    assertEquals(d.runtime.notifies, []);
    assertEquals((await d.day()).workers["w1"].nt, true);
    assertEquals((await d.day()).phase, "E3");
  } finally {
    await d.cleanup();
  }
});

Deno.test("E2: sending with no delivery and no failure is ambiguous: it is not repeated", async () => {
  const d = await daySetup();
  try {
    await d.addWorker("w1", "idle");
    const rec = await beginDayEnd(d);
    okStep(await step(d, "e1"), "e1");
    await d.log.exec({
      id: null,
      session: "o1",
      command: `day e2 ${rec} w1 intent`,
      ok: true,
      detail: "kind=day_end",
    });
    await d.log.exec({ id: null, session: "o1", command: `day e2 ${rec} w1 sending`, ok: true });
    okStep(await step(d, "e2"), "retry");
    assertEquals(d.runtime.notifies, []);
    assertEquals((await d.execs(`day e2 ${rec} w1 notified`)).length, 1);
    assertEquals((await d.day()).phase, "E3");
  } finally {
    await d.cleanup();
  }
});

Deno.test("E2: a notify that does not deliver fails the step after one retry, one REPORT, the machine stays; it is retried", async () => {
  const d = await daySetup();
  try {
    await d.addWorker("w1", "idle");
    const rec = await beginDayEnd(d);
    okStep(await step(d, "e1"), "e1");
    d.runtime.notifyResult = "busy_timeout";
    const out = await step(d, "e2");
    assert(!out.ok && out.error!.includes("stays at E2"), out.error);
    assertEquals((await d.execs(`day e2 ${rec} w1 sending`)).length, 2); // the stated retry
    assertEquals((await d.execs("REPORT day_step_failed e2")).length, 1);
    assertEquals((await d.day()).phase, "E2");
    assert(!(await step(d, "e2")).ok);
    assertEquals((await d.execs("REPORT day_step_failed e2")).length, 1); // never a second REPORT
    d.runtime.notifyResult = "delivered";
    okStep(await step(d, "e2"), "recovered");
    assertEquals(d.runtime.notifies, ["h-w1"]);
    assertEquals((await d.day()).phase, "E3");
  } finally {
    await d.cleanup();
  }
});

Deno.test("E2: an adapter state that cannot be read blocks the step (fail closed)", async () => {
  const d = await daySetup();
  try {
    await d.addWorker("w1", "unknown");
    await beginDayEnd(d);
    okStep(await step(d, "e1"), "e1");
    const out = await step(d, "e2");
    assert(!out.ok && out.error!.includes("could not be read"), out.error);
    assertEquals((await d.day()).phase, "E2");
    assertEquals(d.runtime.notifies, []);
  } finally {
    await d.cleanup();
  }
});

Deno.test("E2: a worker whose last action is STOP under this record is skipped; under an older record it is notified again", async () => {
  const d = await daySetup();
  try {
    await d.addWorker("w1", "idle");
    await d.addWorker("w2", "idle");
    // w2 got STOP day_end under an OLDER record instance
    await d.log.issue({
      id: "old-stop",
      role: "worker",
      session: "w2",
      kind: "STOP",
      detail: "day_end",
      commands: [],
      accepts: ["none"],
      input: { record: "an-older-record" },
    });
    await d.log.done("old-stop", "none");
    const rec = await beginDayEnd(d);
    okStep(await step(d, "e1"), "e1");
    // w1 reaches STOP under the current record before E2 runs
    const w1 = await d.workerNext("w1");
    assert(w1.head.startsWith("ACTION STOP day_end"));
    assertEquals(((await d.log.actions()).get(w1.p.id)!.input as { record: string }).record, rec);
    okStep(await step(d, "e2"), "e2");
    assertEquals(d.runtime.notifies, ["h-w2"]); // w1 skipped, w2 notified (a new instance resets sr)
  } finally {
    await d.cleanup();
  }
});

// ---- E3 ------------------------------------------------------------------------------------

async function toE3(d: D, id = "w1") {
  await d.addWorker(id, "idle");
  const rec = await beginDayEnd(d);
  okStep(await step(d, "e1"), "e1");
  okStep(await step(d, "e2"), "e2");
  await d.workerNext(id);
  return rec;
}

Deno.test("E3: the adapter stop done and the mark lost -> the retry marks and never stops twice", async () => {
  const d = await daySetup();
  try {
    const rec = await toE3(d);
    await d.log.exec({
      id: null,
      session: "tick",
      command: `day e3.stop ${rec} w1 intent`,
      ok: true,
      detail: "stop",
    });
    await d.runtime.stop("h-w1"); // the stop happened, the mark did not
    okStep(await step(d, "e3"), "e3");
    assertEquals(d.runtime.stops, ["h-w1"]);
    assertEquals(await d.sessionState("w1"), "stopped");
    assertEquals((await d.day()).phase, "E5");
  } finally {
    await d.cleanup();
  }
});

Deno.test("E3: the stop intent written and the effect lost -> the retry stops once", async () => {
  const d = await daySetup();
  try {
    const rec = await toE3(d);
    await d.log.exec({
      id: null,
      session: "tick",
      command: `day e3.stop ${rec} w1 intent`,
      ok: true,
      detail: "stop",
    });
    okStep(await step(d, "e3"), "e3");
    assertEquals(d.runtime.stops, ["h-w1"]);
    assertEquals((await d.execs(`day e3.stop ${rec} w1 intent`)).length, 1);
    assertEquals(await d.sessionState("w1"), "stopped");
  } finally {
    await d.cleanup();
  }
});

Deno.test("E3: two concurrent passes stop and mark each worker once", async () => {
  const d = await daySetup();
  try {
    await toE3(d);
    const [a, b] = await Promise.all([step(d, "e3"), step(d, "e3")]);
    assert(a.ok && b.ok, `${a.error} ${b.error}`);
    assertEquals(d.runtime.stops, ["h-w1"]);
    assertEquals(await d.sessionState("w1"), "stopped");
    assertEquals((await d.day()).phase, "E5");
  } finally {
    await d.cleanup();
  }
});

Deno.test("E3: a worker that is idle but never got STOP is not stopped; the timeout is the only way out", async () => {
  const d = await daySetup();
  try {
    await d.addWorker("w1", "working"); // not idle at E2: not notified, not interrupted
    await beginDayEnd(d);
    okStep(await step(d, "e1"), "e1");
    okStep(await step(d, "e2"), "e2");
    d.runtime.states.set("h-w1", "idle"); // it ended its turn without running `next`
    okStep(await step(d, "e3"), "e3");
    assertEquals(d.runtime.stopCalls, []);
    assertEquals(await d.sessionState("w1"), "working");
    assertEquals((await d.day()).phase, "E3");
    const deadline = Date.parse((await d.day()).e3_deadline!);
    okStep(await runStep(d.deps({ clock: () => new Date(deadline) }), "e3", who), "timeout");
    assertEquals((await d.day()).phase, "E4"); // exactly at the deadline
  } finally {
    await d.cleanup();
  }
});

// ---- E4, E5 --------------------------------------------------------------------------------

async function toTimeout(d: D) {
  await d.addWorker("w1", "working");
  const rec = await beginDayEnd(d);
  okStep(await step(d, "e1"), "e1");
  okStep(await step(d, "e2"), "e2");
  const deadline = Date.parse((await d.day()).e3_deadline!);
  const late = d.deps({ clock: () => new Date(deadline + 1000) });
  okStep(await runStep(late, "e3", who), "timeout");
  assertEquals((await d.day()).phase, "E4");
  return rec;
}

Deno.test("E4: the report written and the advance lost -> one REPORT, the retry advances", async () => {
  const d = await daySetup();
  try {
    const rec = await toTimeout(d);
    await d.log.exec({
      id: null,
      session: "o1",
      command: `day e4 ${rec} intent`,
      ok: true,
      detail: "report",
    });
    await d.log.exec({
      id: null,
      session: "o1",
      command: `REPORT day_end_unconfirmed ${rec}`,
      ok: true,
      detail: "x",
    });
    okStep(await step(d, "e4"), "e4");
    assertEquals((await d.execs("REPORT day_end_unconfirmed")).length, 1);
    assertEquals((await d.day()).phase, "E5");
    assertEquals((await d.day()).unconfirmed, ["w1"]);
    assertEquals(await d.sessionState("w1"), "working"); // L6 is left alone
  } finally {
    await d.cleanup();
  }
});

Deno.test("E5: the record written and the advance lost -> the retry advances without a second record", async () => {
  const d = await daySetup();
  try {
    await Deno.writeTextFile(
      `${d.stateDir}/usage.json`,
      JSON.stringify({
        week_share: 0.4,
        five_hour_share: 0.1,
        observed_at: "2026-12-02T09:55:00Z",
      }),
    );
    const rec = await beginDayEnd(d);
    okStep(await step(d, "e1"), "e1");
    okStep(await step(d, "e2"), "e2");
    okStep(await step(d, "e3"), "e3");
    const readUsage = () =>
      Promise.resolve({
        known: true as const,
        weekShare: 0.4,
        fiveHourShare: 0.1,
        observedAt: "2026-12-02T09:55:00Z",
      });
    // the effect done (the line is there) and the advance lost
    await Deno.writeTextFile(
      `${d.stateDir}/usage-samples.jsonl`,
      JSON.stringify({ record: rec, known: false }) + "\n",
    );
    okStep(await step(d, "e5", { readUsage }), "e5");
    const lines = (await Deno.readTextFile(`${d.stateDir}/usage-samples.jsonl`)).trim().split("\n");
    assertEquals(lines.length, 1);
    assertEquals((await d.day()).phase, "E6");
  } finally {
    await d.cleanup();
  }
});

Deno.test("E5: a known reading is recorded as one record", async () => {
  const d = await daySetup();
  try {
    const rec = await beginDayEnd(d);
    okStep(await step(d, "e1"), "e1");
    okStep(await step(d, "e2"), "e2");
    okStep(await step(d, "e3"), "e3");
    const readUsage = () =>
      Promise.resolve({
        known: true as const,
        weekShare: 0.4,
        fiveHourShare: 0.1,
        observedAt: "2026-12-02T09:55:00Z",
      });
    okStep(await step(d, "e5", { readUsage }), "e5");
    const r = JSON.parse((await Deno.readTextFile(`${d.stateDir}/usage-samples.jsonl`)).trim());
    assertEquals([r.record, r.known, r.week_share, r.five_hour_share], [rec, true, 0.4, 0.1]);
  } finally {
    await d.cleanup();
  }
});

// ---- E6 ------------------------------------------------------------------------------------

async function toE6(d: D) {
  const rec = await beginDayEnd(d);
  for (const s of ["e1", "e2", "e3", "e5"] as const) okStep(await step(d, s), s);
  assertEquals((await d.day()).phase, "E6");
  return rec;
}

Deno.test("E6: a handoff item whose kind has no consumer fails the step closed; nothing is dropped or written", async () => {
  const d = await daySetup();
  try {
    await toE6(d);
    await d.log.issue({
      id: "open-merge",
      role: "orchestrator",
      session: "o1",
      task: "pr-1",
      kind: "MERGE",
      commands: [],
      accepts: ["ok", "failed"],
      input: {},
    });
    const out = await step(d, "e6");
    assert(!out.ok && out.error!.includes("open_action:MERGE"), out.error);
    assertEquals(await d.readJson("handoff.json"), null);
    assertEquals((await d.day()).phase, "E6");
    assertEquals((await d.execs("REPORT day_step_failed e6")).length, 1);
    assert(!(await step(d, "e6")).ok);
    assertEquals((await d.execs("REPORT day_step_failed e6")).length, 1);
    // once the thing is closed the step goes on
    await d.log.done("open-merge", "ok");
    okStep(await step(d, "e6"), "e6");
    assertEquals((await d.day()).phase, "E7");
  } finally {
    await d.cleanup();
  }
});

Deno.test("E6: every open kind is handed off; a day-step RUN is not an item; an earlier unconsumed item is kept", async () => {
  const d = await daySetup();
  try {
    await toE6(d);
    // an earlier day end left an item nobody consumed: it must survive
    const prev: HandoffFile = {
      version: 1,
      record: "older",
      written_at: "2026-12-01T00:00:00Z",
      items: [{
        id: "open_gate:g-old",
        kind: "open_gate",
        ref: "g-old",
        next_action: CONSUMERS.open_gate,
        consumed: false,
      }],
    };
    await writeHandoff(d.stateDir, prev);
    await d.log.issue({
      id: "a-dispatch",
      role: "orchestrator",
      session: "o1",
      task: "t9",
      kind: "DISPATCH",
      detail: "w9",
      commands: [],
      accepts: ["ok", "failed"],
      input: {},
    });
    await d.log.issue({
      id: "a-recv",
      role: "orchestrator",
      session: "o1",
      kind: "RECEIVE",
      detail: "turn-q",
      commands: [],
      accepts: [],
      input: {},
    });
    await d.log.issue({
      id: "a-ask",
      role: "orchestrator",
      session: "o1",
      kind: "ASK",
      detail: "turn-q",
      commands: [],
      accepts: ["filled"],
      input: {},
    });
    await d.log.issue({
      id: "a-run",
      role: "orchestrator",
      session: "o1",
      task: "day:e6",
      kind: "RUN",
      commands: ["baton day e6 --record r"],
      accepts: ["ok"],
      input: {},
    });
    await d.scene("scene-1", "kind_a", { f: "x" }, ["A", "B"]);
    okStep(await step(d, "e6", { openGates: () => Promise.resolve(["g-1"]) }), "e6");
    const h = await d.readJson("handoff.json") as HandoffFile;
    assertEquals(
      h.items.map((i) => i.id).sort(),
      [
        "open_ask:a-ask",
        "open_dispatch:a-dispatch",
        "open_gate:g-1",
        "open_gate:g-old",
        "open_receive:a-recv",
        "unrouted_scene:scene-1",
      ],
    );
    for (const i of h.items) assertEquals(i.next_action, CONSUMERS[i.kind]);
    assertEquals((await d.day()).handoff.written, true);
  } finally {
    await d.cleanup();
  }
});

Deno.test("E6: the handoff written and the advance lost -> the retry keeps the same items", async () => {
  const d = await daySetup();
  try {
    const rec = await toE6(d);
    okStep(await step(d, "e6", { openGates: () => Promise.resolve(["g-1"]) }), "first");
    // forget the advance: put the machine back at E6 under the same record
    const day = await d.day();
    await Deno.writeTextFile(`${d.stateDir}/day.json`, JSON.stringify({ ...day, phase: "E6" }));
    const before = await d.readJson("handoff.json");
    okStep(await step(d, "e6", { openGates: () => Promise.resolve(["g-1"]) }), "retry");
    const after = await d.readJson("handoff.json");
    assertEquals(after.items, before.items);
    assertEquals(after.record, rec);
    assertEquals((await d.execs(`day e6 ${rec} intent`)).length, 1);
  } finally {
    await d.cleanup();
  }
});

Deno.test("E6: a task store that cannot be read fails the step when workers are not stopped", async () => {
  const d = await daySetup();
  try {
    await d.addWorker("w1", "working");
    await beginDayEnd(d);
    okStep(await step(d, "e1"), "e1");
    okStep(await step(d, "e2"), "e2");
    const deadline = Date.parse((await d.day()).e3_deadline!);
    okStep(await runStep(d.deps({ clock: () => new Date(deadline + 1) }), "e3", who), "timeout");
    okStep(await step(d, "e4"), "e4");
    okStep(await step(d, "e5"), "e5");
    const out = await step(d, "e6", { heldTasks: () => Promise.reject(new Error("bd is down")) });
    assert(!out.ok && out.error!.includes("bd is down"), out.error);
    assertEquals(await d.readJson("handoff.json"), null);
    assertEquals((await d.day()).phase, "E6");
  } finally {
    await d.cleanup();
  }
});

// ---- E7, E8 --------------------------------------------------------------------------------

async function toE7(d: D) {
  const rec = await toE6(d);
  okStep(await step(d, "e6"), "e6");
  assertEquals((await d.day()).phase, "E7");
  return rec;
}

Deno.test("E7: configured hooks run once; not configured is recorded explicitly; the collector alone is completed on a retry", async () => {
  const d = await daySetup();
  try {
    const rec = await toE7(d);
    await Deno.writeTextFile(
      `${d.stateDir}/hooks.json`,
      JSON.stringify({ trigger_disable: ["trigger-off", "--now"] }),
    );
    const ran: string[][] = [];
    // the trigger was disabled by an earlier run (its state is written), the advance was lost
    await writeSwitch(d.stateDir, "trigger", {
      version: 1,
      enabled: false,
      record: rec,
      at: "t",
      hook: "ran",
    });
    okStep(
      await step(d, "e7", { runHook: (a) => (ran.push(a), Promise.resolve({ code: 0 })) }),
      "e7",
    );
    assertEquals(ran, []); // the trigger hook is not run again
    assertEquals((await d.readJson("trigger.json")).hook, "ran");
    assertEquals((await d.readJson("collector.json")).hook, "not_configured"); // explicit, not silent
    assertEquals((await d.day()).phase, "E8");
  } finally {
    await d.cleanup();
  }
});

Deno.test("E7: a hook that fails (or a hooks file that does not parse) fails the step; nothing is recorded as ok", async () => {
  const d = await daySetup();
  try {
    await toE7(d);
    await Deno.writeTextFile(
      `${d.stateDir}/hooks.json`,
      JSON.stringify({ collector_stop: ["stop-collector"] }),
    );
    const bad = await step(d, "e7", { runHook: () => Promise.resolve({ code: 3 }) });
    assert(!bad.ok && bad.error!.includes("exited 3"), bad.error);
    assertEquals((await d.day()).phase, "E7");
    assertEquals(await d.readJson("collector.json"), null);
    assertEquals((await d.execs("REPORT day_step_failed e7")).length, 1);
    // a hooks file that is not valid is a failure, never `not_configured`
    await Deno.writeTextFile(`${d.stateDir}/hooks.json`, "{broken");
    assert(!(await step(d, "e7")).ok);
    // fixed: the step completes
    await Deno.writeTextFile(
      `${d.stateDir}/hooks.json`,
      JSON.stringify({ collector_stop: ["stop-collector"] }),
    );
    okStep(await step(d, "e7", { runHook: () => Promise.resolve({ code: 0 }) }), "e7");
    assertEquals((await d.readJson("collector.json")).hook, "ran");
    assertEquals((await d.day()).phase, "E8");
    // tick does nothing once the trigger is off
    await d.tick();
    assert(d.h.lines.join().includes('"trigger":"disabled"'), d.h.lines.join());
  } finally {
    await d.cleanup();
  }
});

Deno.test("E8: the report written and the advance lost -> one REPORT, the machine goes off", async () => {
  const d = await daySetup();
  try {
    const rec = await toE7(d);
    okStep(await step(d, "e7"), "e7");
    await d.log.exec({
      id: null,
      session: "o1",
      command: `day e8 ${rec} intent`,
      ok: true,
      detail: "report",
    });
    await d.log.exec({
      id: null,
      session: "o1",
      command: `REPORT day_end ${rec}`,
      ok: true,
      detail: "x",
    });
    okStep(await step(d, "e8"), "e8");
    assertEquals((await d.execs("REPORT day_end ")).length, 1);
    assertEquals((await d.day()).phase, "Off");
    assertEquals((await d.day()).de_done, true);
  } finally {
    await d.cleanup();
  }
});

Deno.test("two concurrent runs of one step write it once", async () => {
  const d = await daySetup();
  try {
    const rec = await toE6(d);
    okStep(await step(d, "e6"), "e6");
    await Promise.all([step(d, "e7"), step(d, "e7")]).then(([a, b]) =>
      assert(a.ok && b.ok, `${a.error} ${b.error}`)
    );
    assertEquals((await d.execs(`day e7 ${rec} intent`)).length, 1);
    assertEquals((await d.execs(`day e7 ${rec} trigger disabled`)).length, 1);
  } finally {
    await d.cleanup();
  }
});

// ---- the projection onto the port ---------------------------------------------------------

const wf = (id: string, over: Partial<WorkerFact> = {}): WorkerFact => ({
  id,
  l6: "Active",
  ad: "Idle",
  adapterKnown: true,
  last: "LNone",
  sr: false,
  turn: "AtNext",
  nt: false,
  tries: 0,
  done6: false,
  ...over,
});
const facts = (
  phase: "E2" | "E3" | "E1" | "E6",
  workers: WorkerFact[],
  over: Partial<DayFacts> = {},
): DayFacts => ({
  day: { ...defaultDay(), phase, mode: "KDayEnd", record: "r" },
  rde: true,
  raw: false,
  trig: true,
  coll: true,
  ho: false,
  items: false,
  workers,
  ...over,
});

Deno.test("projection: N workers on the two slots (forall over pairs, exists for the timeout, a filler for none)", () => {
  // e2_done is a forall: one idle worker nobody notified blocks it, whatever the others are
  const blocked = [wf("a", { nt: true }), wf("b"), wf("c", { ad: "Working" })];
  assert(!legalAll(facts("E2", blocked), "e2_done").ok);
  assert(
    legalAll(
      facts("E2", [wf("a", { nt: true }), wf("b", { sr: true }), wf("c", { ad: "Working" })]),
      "e2_done",
    ).ok,
  );
  // e3_complete: every worker stopped; e3_timeout: some worker is not
  const mixed = [wf("a", { l6: "Stopped", ad: "Absent" }), wf("b")];
  assert(!legalAll(facts("E3", mixed), "e3_complete").ok);
  assert(legalTimeout(facts("E3", mixed)).ok);
  const stopped = [
    wf("a", { l6: "Stopped", ad: "Absent" }),
    wf("b", { l6: "Stopped", ad: "Absent" }),
  ];
  assert(legalAll(facts("E3", stopped), "e3_complete").ok);
  assert(!legalTimeout(facts("E3", stopped)).ok);
  assert(allStopped(facts("E3", stopped)) && !allStopped(facts("E3", mixed)));
  // no workers: complete holds vacuously, the timeout does not
  assert(legalAll(facts("E3", []), "e3_complete").ok);
  assert(!legalTimeout(facts("E3", [])).ok);
  // a per-worker operation is checked on the worker's own pair
  assert(legalWorker(facts("E3", [wf("a", { last: "LStopDE" })]), "e3_stop", "a").ok);
  assert(!legalWorker(facts("E3", [wf("a")]), "e3_stop", "a").ok); // no STOP <k> yet
  assert(
    !legalWorker(facts("E3", [wf("a", { last: "LStopDE" })], { rde: false }), "e3_stop", "a").ok,
  );
  assert(!legalWorker(facts("E3", [wf("a", { l6: "Stopped", ad: "Absent" })]), "e3_mark", "a").ok);
  assert(legalWorker(facts("E3", [wf("a", { ad: "Absent" })]), "e3_mark", "a").ok);
  assert(!legalWorker(facts("E3", [wf("a")]), "e3_mark", "zz").ok);
});

Deno.test("projection: a step only moves along the model's edges", () => {
  // E1 only from E1; E6 only from E6 ...
  assert(legalPhase(facts("E1", []), "e1").ok);
  assert(!legalPhase(facts("E2", []), "e1").ok);
  const e6 = legalPhase(facts("E6", [], { items: true }), "e6");
  assert(e6.ok && e6.state.phase === "E7" && e6.state.ho === true);
  const s = projectPair(facts("E2", [wf("a")]), wf("a"), wf("a"));
  const r = applyLifecycle(s, { name: "e2_notify", params: { w: 0 } });
  assert(r.ok && r.state.ad[0] === "Working" && r.state.nt[0]);
  // away mode: e3_complete goes to Away, e4 goes to Away
  const away = {
    ...facts("E3", []),
    day: { ...defaultDay(), phase: "E3" as const, mode: "KAway" as const, record: "r" },
    rde: false,
    raw: true,
  };
  const c = legalAll(away, "e3_complete");
  assert(c.ok && c.state.phase === "Away");
});

// ---- the handoff table ---------------------------------------------------------------------

Deno.test("handoff: the item kinds are a closed list, each with exactly one non-empty consuming action", () => {
  const kinds = Object.keys(CONSUMERS);
  assert(kinds.length >= 10);
  const texts = Object.values(CONSUMERS);
  assertEquals(new Set(texts).size, texts.length);
  for (const t of texts) assert(t.length > 20);
  const ok = buildItems(kinds.map((k) => ({ kind: k, ref: "r" })));
  assert(ok.ok);
  if (ok.ok) {
    for (const i of ok.items) assertEquals([i.consumed, i.next_action], [false, CONSUMERS[i.kind]]);
  }
  const bad = buildItems([{ kind: "open_gate", ref: "g" }, { kind: "something_new", ref: "x" }]);
  assert(!bad.ok && bad.unhandled[0].kind === "something_new");
  // the scan builds a kind outside the table for an open action it has no consumer for
  const things = scanOpenThings({
    events: [],
    actions: new Map([["m", {
      id: "m",
      role: "orchestrator",
      session: "o1",
      kind: "ROLLOVER",
      commands: [],
      accepts: [],
      input: {},
      issued_at: "t",
    }]]),
    unconfirmed: [],
    heldTasks: [],
    openGates: [],
    rpend: true,
  });
  assertEquals(things.map((t) => t.kind).sort(), ["open_action:ROLLOVER", "pending_rollover"]);
  assert(isDayStepAction({ kind: "RUN", commands: ["baton day e6 --record x"] }));
  assert(!isDayStepAction({ kind: "RUN", commands: ["baton task start t1 --session w1"] }));
  // an earlier file's consumed item that is open again is replaced, an unconsumed one is kept
  const merged = mergeHandoff(
    {
      version: 1,
      record: "a",
      written_at: "t",
      items: [{ id: "i1", kind: "open_gate", ref: "g", next_action: "x", consumed: true }, {
        id: "i2",
        kind: "open_gate",
        ref: "h",
        next_action: "x",
        consumed: false,
      }],
    },
    "b",
    "t2",
    [{ id: "i1", kind: "open_gate", ref: "g", next_action: CONSUMERS.open_gate, consumed: false }],
  );
  assertEquals(merged.items.map((i) => [i.id, i.consumed]), [["i1", false], ["i2", false]]);
});
