// Regression tests of the day-start review (stage B2): who counts as a NEW session, the S6 crash
// window, the rollover evidence guard, the failure marker under tick, the handoff read per step.

import { assert, assertEquals } from "./deps.ts";
import { daySetup } from "./day_support.ts";
import type { D } from "./day_support.ts";
import { dayEnd, nextAs } from "./day_start_support.ts";
import { addTurn } from "./gate_flow_support.ts";
import { ActionLog } from "../src/log/actions.ts";
import { type DayDeps, runStep, type StepOutcome } from "../src/day/steps.ts";
import { beginStart } from "../src/day/start.ts";
import { dayView, type StartStepName } from "../src/day/state.ts";
import { CONSUMERS, type HandoffFile, type HandoffItem, writeHandoff } from "../src/day/handoff.ts";
import { parseEvidence } from "../src/day/rollover.ts";

const who = { session: "o2" };
const sdeps = (d: D, over: Partial<DayDeps> = {}) =>
  d.deps({
    audit: () => Promise.resolve({ caught_up: true }),
    listTimed: () => Promise.resolve({ wakeDue: [], overdue: [] }),
    ...over,
  });
const step = (
  d: D,
  s: StartStepName,
  over: Partial<DayDeps> = {},
  opts: { record?: string; worker?: string; item?: string } = {},
) => runStep(sdeps(d, over), s, who, opts);
const ok = (o: StepOutcome, why: string) => assert(o.ok, `${why}: ${o.error ?? o.lines.join()}`);

async function upTo(d: D, until: StartStepName, over: Partial<DayDeps> = {}) {
  const order: StartStepName[] = ["s1", "s2", "s3", "s4", "s5", "s6", "s7", "s8", "s9", "s10"];
  for (const s of order) {
    if (s === until) return;
    for (let i = 0; i < 10 && (await d.day()).phase === s.toUpperCase(); i++) {
      ok(await step(d, s, over), s);
    }
  }
}

const handoff = (items: Partial<HandoffItem>[]): HandoffFile => ({
  version: 1,
  record: "older",
  written_at: "2026-12-01T00:00:00Z",
  items: items.map((i, n) => ({
    id: `open_ask:a${n}`,
    kind: "open_ask",
    ref: `a${n}`,
    next_action: CONSUMERS.open_ask,
    consumed: false,
    ...i,
  } as HandoffItem)),
});

// ---- (1) who is a NEW session --------------------------------------------------------------------

Deno.test("entry: a NEW session whose first next is a RECEIVE still starts the day at its next opportunity", async () => {
  const d = await daySetup();
  try {
    await dayEnd(d);
    await addTurn(d.stateDir, "turn-n", "o2", 40, "hn");
    const first = await nextAs(d, "o2");
    assert(first.head.startsWith("ACTION RECEIVE turn-n"), first.head); // RECEIVE is still first
    assertEquals((await d.day()).phase, "Off");
    assertEquals((await d.done(first.p.id, "comment:t1")).code, 0);
    const second = await nextAs(d, "o2"); // no STOP in between
    assert(second.head.startsWith("ACTION RUN day:s1"), second.head);
    assertEquals((await d.day()).orch, "o2");
    assertEquals((await d.execs("day begin start")).length, 1);
  } finally {
    await d.cleanup();
  }
});

Deno.test("entry: the day-end session never starts the next day, with or without a pending turn", async () => {
  const d = await daySetup();
  try {
    await dayEnd(d); // o1 ran E1-E8
    await addTurn(d.stateDir, "turn-o", "o1", 40, "ho");
    const rcv = await nextAs(d, "o1");
    assert(rcv.head.startsWith("ACTION RECEIVE turn-o"), rcv.head);
    assertEquals((await d.done(rcv.p.id, "comment:t1")).code, 0);
    const stop = await nextAs(d, "o1");
    assert(stop.head.startsWith("ACTION STOP day_end"), stop.head);
    assertEquals((await d.day()).phase, "Off");
    assertEquals((await d.execs("day begin start")).length, 0);
  } finally {
    await d.cleanup();
  }
});

Deno.test("entry: a session that was handed a day-end step (even without running it) is the old session", async () => {
  const d = await daySetup();
  try {
    await d.receive("day_end", "turn-de", 1);
    const r = await nextAs(d, "o3"); // o3 pulls E1 but its run never happens
    assert(r.head.startsWith("ACTION RUN day:e1"), r.head);
    await d.runStepNext("e1"); // o1 finishes the day end
    await d.runStepNext("e2");
    await d.tick();
    for (const s of ["e5", "e6", "e7", "e8"]) await d.runStepNext(s);
    assertEquals((await d.day()).phase, "Off");
    const stop = await nextAs(d, "o3");
    assert(stop.head.startsWith("ACTION STOP day_end"), stop.head);
    assertEquals((await d.execs("day begin start")).length, 0);
  } finally {
    await d.cleanup();
  }
});

Deno.test("entry: two new sessions racing: ONE starts S1, the loser sees S1 and never a STOP", async () => {
  const d = await daySetup();
  try {
    await dayEnd(d);
    const [a, b] = await Promise.all([nextAs(d, "o2"), nextAs(d, "o3")]);
    assert(a.head.startsWith("ACTION RUN day:s1"), a.head);
    assert(b.head.startsWith("ACTION RUN day:s1"), b.head);
    assertEquals((await d.execs("day begin start")).length, 1);
    assertEquals((await d.day()).phase, "S1");
  } finally {
    await d.cleanup();
  }
});

// ---- (2) S6: a crash between the registry mark and the count ---------------------------------

async function s6Setup(id: string, ids: string[] = [id]) {
  const d = await daySetup();
  await dayEnd(d);
  for (const w of ids) await d.addWorker(w, "absent", "stopped");
  assertEquals((await beginStart(sdeps(d), who)).kind, "started");
  await upTo(d, "s6");
  return d;
}

Deno.test("S6: a crash after the registry mark and before the count counts the failed attempt exactly once on retry", async () => {
  const d = await s6Setup("w1");
  try {
    ok(await step(d, "s6"), "first resume");
    assertEquals(d.runtime.resumes.length, 1);
    assertEquals((await d.day()).workers.w1, { nt: false, tries: 0, done6: true });
    for (let n = 1; n <= 3; n++) {
      d.runtime.states.set("h-w1", "absent"); // it died again
      let crash = true;
      class CrashLog extends ActionLog {
        override exec(e: Parameters<ActionLog["exec"]>[0]) {
          if (crash && e.command.endsWith(" marked")) {
            crash = false;
            return Promise.reject(new Error("crash after the registry mark (injected)"));
          }
          return super.exec(e);
        }
      }
      const log = new CrashLog(`${d.stateDir}/actions.jsonl`, d.h.ctx.clock);
      const out = await step(d, "s6", { log });
      assert(!out.ok, "the crashed run fails");
      // the half-done state: marked stopped in L6, the count not written
      assertEquals(await d.sessionState("w1"), "stopped");
      assertEquals((await d.day()).workers.w1.tries, n - 1);
      assertEquals((await d.day()).workers.w1.done6, true);
      // the retry must not finish S6 on it, and counts ONE attempt
      ok(await step(d, "s6"), `retry ${n}`);
      assertEquals((await d.day()).workers.w1.tries, n);
      assertEquals(d.runtime.resumes.length, Math.min(n + 1, 3));
    }
    assertEquals((await d.day()).workers.w1, { nt: false, tries: 3, done6: true });
    assertEquals((await d.execs("REPORT s6_resume_failed")).length, 1);
    assertEquals(await d.sessionState("w1"), "stopped");
    ok(await step(d, "s6"), "finish");
    assertEquals((await d.day()).phase, "S7");
  } finally {
    await d.cleanup();
  }
});

// ---- (3) rollover: evidence written while rolling over ---------------------------------------

Deno.test("a future-dated rollover evidence is UNKNOWN, not fresh", () => {
  const now = new Date("2026-12-02T10:00:00Z");
  const e = (observed: string) =>
    parseEvidence(JSON.stringify({ observed_at: observed, threshold_reached: true }), now);
  assertEquals(e("2026-12-02T10:00:00Z").known, true);
  assertEquals(e("2026-12-02T10:00:01Z").known, false);
  assertEquals(e("2027-01-01T00:00:00Z").known, false);
});

Deno.test("rollover: a reading the predecessor wrote while rolling over does not re-enter RollingOver", async () => {
  const d = await daySetup();
  try {
    d.useClock(); // 2026-12-02T10:00:00Z + 1 s per call
    await Deno.writeTextFile(
      `${d.stateDir}/policy.json`,
      JSON.stringify({ orchestrator_midday_rollover: "allowed" }),
    );
    const ev = (at: string) =>
      Deno.writeTextFile(
        `${d.stateDir}/rollover-evidence.json`,
        JSON.stringify({ observed_at: at, threshold_reached: true }),
      );
    await ev(new Date(d.clock.now.getTime()).toISOString());
    const r = await nextAs(d, "o1");
    assert(r.head.startsWith("ACTION ROLLOVER"), r.head);
    const entered = (await d.day()).begun_at!;
    // the predecessor's harness writes a reading AFTER the entry, before the completion
    await ev(new Date(Date.parse(entered) + 500).toISOString());
    const out = await d.runLine(r.p);
    assertEquals(out.code, 0, out.errs.join("\n"));
    assertEquals((await d.day()).phase, "Running");
    assert(Date.parse((await d.day()).begun_at!) > Date.parse(entered), "begun_at is refreshed");
    const enters = () =>
      d.execs("day rollover ").then((x) =>
        x.filter((e) => e.type === "exec" && e.command.endsWith(" enter")).length
      );
    assertEquals(await enters(), 1);
    const again = await nextAs(d, "o1");
    assert(!again.head.startsWith("ACTION ROLLOVER"), again.head);
    assertEquals((await d.day()).phase, "Running");
    assertEquals(await enters(), 1);
    // a reading written after the completion is the successor's own: it counts
    await ev(d.deps().log.now());
    const next = await nextAs(d, "o1");
    assert(next.head.startsWith("ACTION ROLLOVER"), next.head);
    assertEquals(await enters(), 2);
  } finally {
    await d.cleanup();
  }
});

// ---- (4) a failure marker is cleared by progress ---------------------------------------------

Deno.test("S6: a worker that makes progress clears the failure marker (the orchestrator is not held)", async () => {
  const d = await s6Setup("w1", ["w1", "w2"]);
  try {
    d.runtime.states.set("h-w1", "dialog");
    const bad = await step(d, "s6");
    assert(!bad.ok, "fails closed");
    assertEquals((await d.day()).failed?.step, "s6");
    assertEquals(dayView(await d.day()).kind, "wait");
    d.runtime.states.set("h-w1", "absent");
    ok(await step(d, "s6"), "progress on w1 (as the tick would run it)");
    assertEquals((await d.day()).failed, null);
    assertEquals(dayView(await d.day()).kind, "step");
  } finally {
    await d.cleanup();
  }
});

Deno.test("S8: an item consumed after a failure clears the failure marker", async () => {
  const d = await daySetup();
  try {
    await dayEnd(d);
    assertEquals((await beginStart(sdeps(d), who)).kind, "started");
    await writeHandoff(
      d.stateDir,
      handoff([{ id: "from_another_version:x", kind: "from_another_version" as never, ref: "x" }, {
        id: "open_ask:a1",
        ref: "a1",
      }]),
    );
    await upTo(d, "s8");
    const bad = await step(d, "s8");
    assert(!bad.ok, "the unknown kind fails closed");
    assertEquals((await d.day()).failed?.step, "s8");
    ok(await step(d, "s8", {}, { item: "open_ask:a1" }), "a consumable item");
    assertEquals((await d.day()).failed, null);
  } finally {
    await d.cleanup();
  }
});

// ---- (5) a corrupt handoff.json blocks only the steps that depend on it ---------------------------

Deno.test("a corrupt handoff.json: E1-E5 and S2-S6 proceed; E6, E7, E8, S1, S8 stop with a REPORT", async () => {
  const d = await daySetup();
  const bad = () => Deno.writeTextFile(`${d.stateDir}/handoff.json`, "{ not json");
  const e = (s: string) => runStep(sdeps(d), s as never, { session: "o1" }, {});
  try {
    await bad();
    await d.receive("day_end", "turn-de", 1);
    await d.runStepNext("e1");
    await d.runStepNext("e2");
    await d.tick();
    assertEquals((await d.day()).phase, "E5");
    await d.runStepNext("e5");
    assertEquals((await d.day()).phase, "E6");
    for (const s of ["e6", "e7", "e8"]) {
      await bad();
      const out = await e(s);
      assert(!out.ok && out.error!.includes("stays at"), `${s}: ${out.error}`);
      assertEquals((await d.execs(`REPORT day_step_failed ${s}`)).length, 1, s);
      assertEquals((await d.day()).phase, s.toUpperCase());
      await writeHandoff(d.stateDir, handoff([{ consumed: true }]));
      ok(await e(s), `${s} with a valid file`);
    }
    assertEquals((await d.day()).phase, "Off");
    // the day start: S1 fails closed, S2-S6 proceed on a corrupt file, S8 fails closed
    assertEquals((await beginStart(sdeps(d), who)).kind, "started");
    await bad();
    const s1 = await step(d, "s1");
    assert(!s1.ok && s1.error!.includes("stays at S1"), s1.error);
    await writeHandoff(d.stateDir, handoff([{ consumed: true }]));
    ok(await step(d, "s1"), "s1");
    await bad();
    for (const s of ["s2", "s3", "s4", "s5", "s6"] as StartStepName[]) {
      ok(await step(d, s), s);
    }
    assertEquals((await d.day()).phase, "S7");
    ok(await step(d, "s7"), "s7");
    const s8 = await step(d, "s8");
    assert(!s8.ok && s8.error!.includes("stays at S8"), s8.error);
    assertEquals((await d.execs("REPORT day_step_failed s8")).length, 1);
  } finally {
    await d.cleanup();
  }
});
