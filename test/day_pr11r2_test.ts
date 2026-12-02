// PR #11 review 2: ownership gaps of the same root cause (adoption only per handed-off item).
//  - S8 adopts EVERY earlier orchestrator session, once, before any item (a predecessor with no item,
//    a gate that closes after S8 or between E6 and S8, concurrent / repeated runs);
//  - an allowed mid-day rollover hands the predecessor's work to the successor (its first writing
//    `next`) and is not issued while the predecessor holds a partially-effected item.
// No bd.

import { assert, assertEquals } from "./deps.ts";
import type { IssuedEvent } from "../src/log/actions.ts";
import { ActionLog } from "../src/log/actions.ts";
import { adoptedSessions, isAdoptedAway } from "../src/log/adopt.ts";
import { ruleKey } from "../src/rules/key.ts";
import { recordScene } from "../src/request/scene.ts";
import { daySetup } from "./day_support.ts";
import type { D } from "./day_support.ts";
import { dayEnd, nextAs, runToRunning } from "./day_start_support.ts";
import { type DayDeps, runStep } from "../src/day/steps.ts";
import { beginStart } from "../src/day/start.ts";
import { type HandoffFile, writeHandoff } from "../src/day/handoff.ts";
import type { StartStepName } from "../src/day/state.ts";

const liveLog = (d: D) => new ActionLog(`${d.stateDir}/actions.jsonl`, () => d.h.ctx.clock());

const issueAs = (
  log: ActionLog,
  session: string,
  id: string,
  kind: IssuedEvent["kind"],
  extra: Partial<Omit<IssuedEvent, "type" | "id" | "kind" | "issued_at">> = {},
) =>
  log.issue({
    id,
    role: "orchestrator",
    session,
    kind,
    commands: [],
    accepts: ["ok"],
    input: {},
    ...extra,
  });

const policy = (d: D, v: unknown) =>
  Deno.writeTextFile(
    `${d.stateDir}/policy.json`,
    JSON.stringify({ orchestrator_midday_rollover: v }),
  );
const evidence = (d: D) =>
  Deno.writeTextFile(
    `${d.stateDir}/rollover-evidence.json`,
    JSON.stringify({
      observed_at: new Date(Date.UTC(2026, 11, 2, 10, 0, 0)).toISOString(),
      threshold_reached: true,
    }),
  );
const register = async (d: D, id: string, handle: string, state = "working" as const) => {
  await d.registry.upsert({
    id,
    runtime: "fake",
    handle,
    cwd: "/w",
    env: {},
    model: "opus",
    agent_definition: "orchestrator",
    role: "orchestrator",
    state,
  });
  d.runtime.states.set(handle, "idle");
};

// ---- an allowed rollover hands the predecessor's work to the successor ------------------------------

async function rolloverSetup() {
  const d = await daySetup();
  d.useClock();
  await policy(d, "allowed");
  await evidence(d);
  await register(d, "o1", "h-o1");
  return d;
}

Deno.test("rollover with a pending review, an `other` turn and an unrouted scene: the successor issues each, once, in the ordinary order; the predecessor is never woken", async () => {
  const d = await rolloverSetup();
  try {
    const log = liveLog(d);
    const o1 = "o1";
    // a pending review (its judgment answered; an open RULE_REVIEW action is issued for it)
    await recordScene(log, {
      id: "sc-old",
      session: o1,
      kind: "reversible_scene",
      scene: { f: "old" },
      facts: { note: "facts of sc-old" },
      answers: ["A", "B"],
    });
    await issueAs(log, o1, "j-old", "WORK", { task: "sc-old", detail: "judge" });
    await log.sceneRouted({
      scene: "sc-old",
      session: o1,
      by: "llm",
      outcome: "A",
      action: "j-old",
    });
    await log.done("j-old", "A");
    // an unrouted scene
    await recordScene(log, {
      id: "sc-u",
      session: o1,
      kind: "reversible_scene",
      scene: { f: "u" },
      facts: { note: "facts of sc-u" },
      answers: ["A", "B"],
    });
    // a classified `other` turn
    await log.receiveOther({ action: "a-oth", session: o1, turn: "turn-a" });

    // the threshold is reached while all three are pending: the predecessor is rolled over
    const r = await nextAs(d, o1);
    assert(r.head.startsWith("ACTION ROLLOVER"), r.head);
    assertEquals((await d.day()).phase, "RollingOver");
    const out = await d.runLine(r.p);
    assertEquals(out.code, 0, out.errs.join("\n"));
    assertEquals((await d.day()).phase, "Running");
    assertEquals(await d.sessionState(o1), "retired");
    await d.done(r.p.id, "ok");

    // the predecessor is retired: a tick never wakes it, whatever is pending
    const before = d.runtime.notifies.length;
    await d.tick();
    assert(!d.runtime.notifies.slice(before).includes("h-o1"), "the predecessor is never woken");

    // the successor o2 pulls its first `next`: it adopts o1 and issues each piece of work, once
    const seen: { kind: string; ref: string }[] = [];
    for (let i = 0; i < 12; i++) {
      const n = await nextAs(d, "o2");
      const a = (await log.actions()).get(n.p.id)!;
      assertEquals(a.session, "o2");
      if (a.kind === "WAIT") break;
      seen.push({ kind: a.kind, ref: a.detail ?? a.task ?? "" });
      await log.done(
        a.id,
        a.kind === "WORK"
          ? "A"
          : a.kind === "RULE_REVIEW"
          ? "no_rule"
          : a.kind === "ASK"
          ? "filled"
          : "other",
      );
    }
    assertEquals(seen.map((s) => s.kind), ["RULE_REVIEW", "WORK", "RULE_REVIEW", "ASK"]);
    assertEquals(seen[0].ref, "judge:j-old");
    assertEquals(seen[1].ref, "judge");
    assertEquals(seen[3].ref, "turn-a");
    const events = await log.events();
    assertEquals(events.filter((e) => e.type === "session_adopt").length, 1);
    assertEquals([...adoptedSessions(events, "o2")].sort(), ["o1", "o2"]);
    assert(isAdoptedAway(events, "o1"));
    // once each: one judge per scene, one ASK per turn
    const acts = [...(await log.actions()).values()].filter((x) => x.session === "o2");
    assertEquals(acts.filter((x) => x.kind === "ASK").length, 1);
    assertEquals(acts.filter((x) => x.kind === "WORK").map((x) => x.task), ["sc-u"]);
    // the predecessor decides nothing: its `next` is a WAIT, nothing is open under it
    const p = await nextAs(d, o1);
    assert(p.head.startsWith("ACTION WAIT") || p.head.startsWith("ACTION STOP"), p.head);
  } finally {
    await d.cleanup();
  }
});

Deno.test("rollover: the successor adopts once, however often or concurrently it asks", async () => {
  const d = await rolloverSetup();
  try {
    const log = liveLog(d);
    await log.receiveOther({ action: "a-oth", session: "o1", turn: "turn-a" });
    // an open ASK of the predecessor with no partial effect: handed over (superseded, re-issued)
    await issueAs(log, "o1", "ask-1", "ASK", { detail: "turn-a", accepts: ["filled"] });
    const r = await nextAs(d, "o1");
    assert(r.head.startsWith("ACTION ROLLOVER"), r.head);
    assertEquals((await d.runLine(r.p)).code, 0);
    const [a, b] = await Promise.all([nextAs(d, "o2"), nextAs(d, "o2")]);
    assert(a.head.startsWith("ACTION") && b.head.startsWith("ACTION"));
    await nextAs(d, "o2");
    assertEquals((await log.events()).filter((e) => e.type === "session_adopt").length, 1);
    const acts = await log.actions();
    assertEquals(acts.get("ask-1")?.result, "superseded");
    const asks = [...acts.values()].filter((x) => x.kind === "ASK" && x.session === "o2");
    assertEquals(asks.map((x) => x.detail), ["turn-a"]);
  } finally {
    await d.cleanup();
  }
});

Deno.test("the adoption chain is followed to its root however long: 80 successive day starts still reach the oldest session", async () => {
  const d = await rolloverSetup();
  try {
    const log = liveLog(d);
    for (let i = 0; i < 80; i++) {
      await log.adopt({ from: `s${i}`, to: `s${i + 1}`, record: `r${i}` });
    }
    const owned = adoptedSessions(await log.events(), "s80");
    assert(owned.has("s0"), "the oldest session's work is still owned by the current one");
    assertEquals(owned.size, 81);
    assert(isAdoptedAway(await log.events(), "s0"));
    assertEquals(adoptedSessions(await log.events(), "s0").size, 0);
  } finally {
    await d.cleanup();
  }
});

Deno.test("an adoption whose closes were cut short is finished by the next sweep: the adoption event alone is not completion", async () => {
  const d = await rolloverSetup();
  try {
    const log = liveLog(d);
    await log.receiveOther({ action: "a-oth", session: "o1", turn: "turn-b" });
    await issueAs(log, "o1", "ask-2", "ASK", { detail: "turn-b", accepts: ["filled"] });
    // the process died after the event, before the `superseded` close
    await log.adopt({ from: "o1", to: "o2", record: "rec-x" });
    assertEquals((await log.actions()).get("ask-2")?.done_at, undefined);
    const { adoptEarlierOrchestrators } = await import("../src/day/adoption.ts");
    const done = await adoptEarlierOrchestrators(
      { log, registry: d.registry },
      "o2",
      "rec-y",
    );
    assertEquals(done.map((x) => x.from), ["o1"]);
    assertEquals((await log.actions()).get("ask-2")?.result, "superseded");
    // and never a second adoption event
    assertEquals((await log.events()).filter((e) => e.type === "session_adopt").length, 1);
    // finished: a later sweep has nothing left to do
    assertEquals(
      (await adoptEarlierOrchestrators({ log, registry: d.registry }, "o2", "rec-z")).length,
      0,
    );
  } finally {
    await d.cleanup();
  }
});

Deno.test("rollover is not issued while the predecessor holds a partially-effected item; it fails closed (REPORT, stays Running) and goes ahead once the item is finished", async () => {
  const d = await rolloverSetup();
  try {
    const log = liveLog(d);
    // an ASK that already opened its gate but is not closed (for a turn still pending)
    await log.receiveOther({ action: "a-g", session: "o1", turn: "turn-g" });
    await issueAs(log, "o1", "ask-g", "ASK", { detail: "turn-g", accepts: ["filled"] });
    await log.exec({ id: "ask-g", session: "o1", command: "gate open g-1", ok: true });
    for (let i = 0; i < 2; i++) {
      const r = await nextAs(d, "o1");
      assert(!r.head.startsWith("ACTION ROLLOVER"), r.head);
      assert(r.errs.join("\n").includes("already opened its gate"), r.errs.join("\n"));
      assertEquals((await d.day()).phase, "Running");
    }
    // one REPORT for the one reason, however often it is retried
    assertEquals((await d.execs("REPORT rollover_refused o1")).length, 1);
    assertEquals((await log.events()).filter((e) => e.type === "session_adopt").length, 0);
    // finish the ASK: the rollover is issued now
    await log.done("ask-g", "filled");
    const r = await nextAs(d, "o1");
    assert(r.head.startsWith("ACTION ROLLOVER"), r.head);
  } finally {
    await d.cleanup();
  }
});

Deno.test("rollover step: a partial effect that appeared after the ROLLOVER was issued refuses the retirement; nothing moved", async () => {
  const d = await rolloverSetup();
  try {
    const log = liveLog(d);
    const r = await nextAs(d, "o1");
    assert(r.head.startsWith("ACTION ROLLOVER"), r.head);
    await issueAs(log, "o1", "ask-g", "ASK", { detail: "turn-g", accepts: ["filled"] });
    await log.exec({ id: "ask-g", session: "o1", command: "gate open g-1", ok: true });
    const out = await d.runLine(r.p);
    assertEquals(out.code, 1);
    assertEquals((await d.day()).phase, "RollingOver");
    assertEquals(await d.sessionState("o1"), "working");
    await log.done("ask-g", "filled");
    const again = await d.runLine(r.p);
    assertEquals(again.code, 0, again.errs.join("\n"));
    assertEquals((await d.day()).phase, "Running");
    assertEquals(await d.sessionState("o1"), "retired");
  } finally {
    await d.cleanup();
  }
});

// ---- S8 adopts every earlier orchestrator session ---------------------------------------------------

const gateTemplate = async () => ({
  decide: "d",
  why: "w",
  effects: ["a", "b"],
  recommend: { option: "A", reason: "r" },
  options: ["A", "B"],
  approval: false,
  kind: "receive_other",
  key_text: (await ruleKey("receive_other", { text_hash: "zz" })).key_text,
});

/** A predecessor o9 whose ASK is complete: the gate is open, the ASK closed `filled`. */
async function completeGate(d: D) {
  const log = liveLog(d);
  await issueAs(log, "o9", "ask-g1", "ASK", { detail: "turn-g", accepts: ["filled"] });
  const o = await d.gates.open({ action: "ask-g1", template: await gateTemplate() });
  assert(o.ok);
  await log.exec({ id: "ask-g1", session: "o9", command: `gate open ${o.view.id}`, ok: true });
  await log.done("ask-g1", "filled");
  return { log, gate: o.view.id };
}

const handoffOf = (gate: string): HandoffFile => ({
  version: 1,
  record: "older",
  written_at: "2026-12-01T00:00:00Z",
  items: [{
    id: `open_gate:${gate}`,
    kind: "open_gate",
    ref: gate,
    next_action: "x",
    consumed: false,
  }],
});

Deno.test("an open gate whose ASK is complete: consuming open_gate adopts the predecessor; a gate closed outside baton after S8 gives the NEW session its RULE_REVIEW", async () => {
  const d = await daySetup();
  try {
    const { log, gate } = await completeGate(d);
    await dayEnd(d);
    await writeHandoff(d.stateDir, handoffOf(gate));
    await runToRunning(d, "o2");
    const events = await log.events();
    assert(isAdoptedAway(events, "o9"), "the predecessor is adopted");
    assertEquals(events.filter((e) => e.type === "session_adopt" && e.from === "o9").length, 1);
    const h = await d.readJson("handoff.json") as HandoffFile;
    assertEquals([h.items[0].consumed, h.items[0].outcome], [true, "open"]);
    // `bd close` outside baton
    d.gates.externalClose(gate);
    const rr = await nextAs(d, "o2");
    assertEquals(rr.p.kind, "RULE_REVIEW", rr.lines.join("\n"));
    assertEquals(rr.p.task, gate);
    assertEquals((await log.actions()).get(rr.p.id)?.session, "o2");
    // the predecessor is not offered it
    const old = await nextAs(d, "o9");
    assert(old.head.startsWith("ACTION WAIT") || old.head.startsWith("ACTION STOP"), old.head);
  } finally {
    await d.cleanup();
  }
});

Deno.test("a gate that closes between E6 and S8 still produces its review for the new session", async () => {
  const d = await daySetup();
  try {
    const { log, gate } = await completeGate(d);
    await dayEnd(d);
    await writeHandoff(d.stateDir, handoffOf(gate));
    d.gates.externalClose(gate); // after E6 wrote the handoff, before S8 consumes it
    await runToRunning(d, "o2");
    const h = await d.readJson("handoff.json") as HandoffFile;
    assertEquals([h.items[0].consumed, h.items[0].outcome], [true, "resolved"]);
    assert(isAdoptedAway(await log.events(), "o9"), "adopted although the item resolved");
    const rr = await nextAs(d, "o2");
    assertEquals(rr.p.kind, "RULE_REVIEW", rr.lines.join("\n"));
    assertEquals(rr.p.task, gate);
    assertEquals((await log.actions()).get(rr.p.id)?.session, "o2");
  } finally {
    await d.cleanup();
  }
});

// ---- no item, retries, concurrency, fail closed ----------------------------------------------------

const sdeps = (d: D, over: Partial<DayDeps> = {}) =>
  d.deps({
    audit: () => Promise.resolve({ caught_up: true }),
    listTimed: () => Promise.resolve({ wakeDue: [], overdue: [] }),
    ...over,
  });
const step = (d: D, s: StartStepName, item?: string) =>
  runStep(sdeps(d), s, { session: "o2" }, { item });

async function toS8(d: D, items: HandoffFile["items"]) {
  await dayEnd(d);
  assertEquals((await beginStart(sdeps(d), { actionId: null, session: "o2" })).kind, "started");
  await writeHandoff(d.stateDir, {
    version: 1,
    record: "older",
    written_at: "2026-12-01T00:00:00Z",
    items,
  });
  for (const s of ["s1", "s2", "s3", "s4", "s5", "s6", "s7"] as StartStepName[]) {
    for (let i = 0; i < 12 && (await d.day()).phase === s.toUpperCase(); i++) {
      const o = await step(d, s);
      assert(o.ok, `${s}: ${o.error}`);
    }
  }
  assertEquals((await d.day()).phase, "S8");
}

Deno.test("S8 with NO handoff item adopts every earlier orchestrator session, once, also across retries and concurrent runs", async () => {
  const d = await daySetup();
  try {
    const log = liveLog(d);
    await issueAs(log, "o9", "x-1", "WAIT");
    await log.done("x-1", "ok");
    await register(d, "o8", "h-o8"); // registered in L6 only: no action in L1
    await toS8(d, []);
    const [a, b] = await Promise.all([step(d, "s8"), step(d, "s8")]);
    assert(a.ok && b.ok, `${a.error} ${b.error}`);
    assertEquals((await d.day()).phase, "S9");
    const events = await log.events();
    for (const s of ["o8", "o9", "o1"]) {
      assert(isAdoptedAway(events, s), `${s} is adopted`);
      assertEquals(events.filter((e) => e.type === "session_adopt" && e.from === s).length, 1, s);
    }
    assertEquals([...adoptedSessions(events, "o2")].sort(), ["o1", "o2", "o8", "o9"]);
    // a retry of the step writes nothing more
    const again = await step(d, "s8");
    assert(again.ok);
    assertEquals((await log.events()).filter((e) => e.type === "session_adopt").length, 3);
  } finally {
    await d.cleanup();
  }
});

Deno.test("S8: a predecessor with a partially-effected open ASK and no item fails S8 closed before anything is adopted", async () => {
  const d = await daySetup();
  try {
    const log = liveLog(d);
    await issueAs(log, "o9", "ask-g", "ASK", { detail: "turn-g", accepts: ["filled"] });
    await log.exec({ id: "ask-g", session: "o9", command: "gate open g-1", ok: true });
    await toS8(d, []);
    const out = await step(d, "s8");
    assert(!out.ok && out.error!.includes("already opened its gate"), out.error);
    assertEquals((await d.day()).phase, "S8");
    assertEquals((await log.events()).filter((e) => e.type === "session_adopt").length, 0);
    await log.done("ask-g", "filled");
    const ok = await step(d, "s8");
    assert(ok.ok, ok.error);
    assert(isAdoptedAway(await log.events(), "o9"));
  } finally {
    await d.cleanup();
  }
});
