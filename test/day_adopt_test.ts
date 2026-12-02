// PR #11 review 1: the day start's S8 really TRANSFERS the work a predecessor orchestrator session
// left (ownership by an L1 `session_adopt` event, one helper, every session-filtered query of the
// orchestrator flow reads it), and gives a gone holder's task back to the open queue. No bd.

import { assert, assertEquals } from "./deps.ts";
import type { IssuedEvent, LogEvent } from "../src/log/actions.ts";
import { ActionLog } from "../src/log/actions.ts";
import { adoptedSessions, adopterSince, isAdoptedAway } from "../src/log/adopt.ts";
import {
  blocksNewDecision,
  nextIssuedExcludingSystem,
  pendingReview,
  reviewViolations,
} from "../src/core/review.ts";
import { ruleKey } from "../src/rules/key.ts";
import { recordScene } from "../src/request/scene.ts";
import { daySetup } from "./day_support.ts";
import type { D } from "./day_support.ts";
import { dayEnd, nextAs } from "./day_start_support.ts";
import { addTurn } from "./gate_flow_support.ts";
import { type DayDeps, runStep } from "../src/day/steps.ts";
import { beginStart } from "../src/day/start.ts";
import { type HandoffFile, writeHandoff } from "../src/day/handoff.ts";
import type { StartStepName } from "../src/day/state.ts";

const at = (n: number) => new Date(Date.UTC(2026, 11, 2, 0, n)).toISOString();
const adopt = (from: string, to: string, n: number, record = "r"): LogEvent => ({
  type: "session_adopt",
  from,
  to,
  record,
  at: at(n),
});

// ---- the helper ---------------------------------------------------------------------------------

Deno.test("adoptedSessions: exclusive ownership, chains, and a session that returns", () => {
  const none: LogEvent[] = [];
  assertEquals([...adoptedSessions(none, "o1")], ["o1"]);
  // o2 adopts o1: o2 owns both, o1 owns nothing (it is not woken for work that is not its own)
  const e1 = [adopt("o1", "o2", 1)];
  assertEquals([...adoptedSessions(e1, "o2")].sort(), ["o1", "o2"]);
  assertEquals([...adoptedSessions(e1, "o1")], []);
  assertEquals(isAdoptedAway(e1, "o1"), true);
  assertEquals(isAdoptedAway(e1, "o2"), false);
  // a chain: o3 adopts o2 (which had adopted o1): o3 owns all three
  const e2 = [...e1, adopt("o2", "o3", 2)];
  assertEquals([...adoptedSessions(e2, "o3")].sort(), ["o1", "o2", "o3"]);
  assertEquals([...adoptedSessions(e2, "o2")], []);
  // o1 comes back and adopts o3: no cycle, o1 owns everything and the others nothing
  const e3 = [...e2, adopt("o3", "o1", 3)];
  assertEquals([...adoptedSessions(e3, "o1")].sort(), ["o1", "o2", "o3"]);
  assertEquals([...adoptedSessions(e3, "o3")], []);
  assertEquals([...adoptedSessions(e3, "o2")], []);
  // a self-adoption in the log reads as nothing
  assertEquals([...adoptedSessions([adopt("o1", "o1", 1)], "o1")], ["o1"]);
  // who took the work over, and since when
  assertEquals([...adopterSince(e2, "o1").entries()], [["o2", at(1)], ["o3", at(2)]]);
});

Deno.test("ActionLog.adopt is idempotent per (from, to, record) and refuses a self-adoption", async () => {
  const d = await daySetup();
  try {
    const log = new ActionLog(`${d.stateDir}/actions.jsonl`, () => new Date());
    assertEquals(await log.adopt({ from: "o1", to: "o2", record: "r" }), true);
    assertEquals(await log.adopt({ from: "o1", to: "o2", record: "r" }), false);
    assertEquals(await log.adopt({ from: "o1", to: "o2", record: "r2" }), true);
    let threw = false;
    try {
      await log.adopt({ from: "o1", to: "o1", record: "r" });
    } catch {
      threw = true;
    }
    assert(threw);
    assertEquals((await log.events()).filter((e) => e.type === "session_adopt").length, 2);
  } finally {
    await d.cleanup();
  }
});

// ---- the review module reads ownership ------------------------------------------------------------

const issued = (
  id: string,
  session: string,
  kind: IssuedEvent["kind"],
  n: number,
  extra: Partial<IssuedEvent> = {},
): LogEvent => ({
  type: "issued",
  id,
  role: "orchestrator",
  session,
  kind,
  commands: [],
  accepts: [],
  input: {},
  issued_at: at(n),
  ...extra,
});

Deno.test("review: a superseded RULE_REVIEW clears nothing; the adopter owns the review", () => {
  const base: LogEvent[] = [
    {
      type: "gate_closed",
      gate: "g1",
      session: "o1",
      token: "A",
      actor: "u",
      at: at(1),
      source: "baton",
    },
    issued("rr", "o1", "RULE_REVIEW", 2, { detail: "gate:g1" }),
  ];
  assertEquals(pendingReview(base).map((p) => p.ref), ["gate:g1"]);
  // closed `superseded` (S8 handed it over): still pending
  const sup = [
    ...base,
    { type: "done", id: "rr", done_at: at(3), result: "superseded" } as LogEvent,
  ];
  assertEquals(pendingReview(sup).map((p) => p.ref), ["gate:g1"]);
  // the same close with any other result is the review being done
  const done = [...base, { type: "done", id: "rr", done_at: at(3), result: "no_rule" } as LogEvent];
  assertEquals(pendingReview(done), []);
  // ownership: o1 blocks while o1's review pends; after o2 adopts o1 it is o2's, not o1's
  assertEquals(blocksNewDecision(sup, "o1"), true);
  assertEquals(blocksNewDecision(sup, "o2"), false);
  const adopted = [...sup, adopt("o1", "o2", 4)];
  assertEquals(blocksNewDecision(adopted, "o2"), true);
  assertEquals(blocksNewDecision(adopted, "o1"), false);
  // the window of the review is closed by the adopter's RULE_REVIEW, not by the superseded one
  const reissued = [
    ...adopted,
    issued("rr2", "o2", "RULE_REVIEW", 5, { detail: "gate:g1" }),
    { type: "done", id: "rr2", done_at: at(6), result: "no_rule" } as LogEvent,
  ];
  assertEquals(pendingReview(reissued), []);
  assertEquals([...reviewViolations(reissued).keys()], []);
  // the next action "of the session" counts the adopter's from the time it took the work over
  const ev = [...adopted, issued("x", "o2", "ASK", 6)];
  assertEquals(nextIssuedExcludingSystem(ev, "o1", at(1))?.id, "rr"); // its own, before the handover
  assertEquals(nextIssuedExcludingSystem(ev, "o1", at(3))?.id, "x");
  assertEquals(nextIssuedExcludingSystem(ev, "o3", at(1)), undefined);
});

// ---- the cycle day end -> day start -----------------------------------------------------------------

const who2 = { session: "o2" };
const sdeps = (d: D, over: Partial<DayDeps> = {}) =>
  d.deps({
    audit: () => Promise.resolve({ caught_up: true }),
    listTimed: () => Promise.resolve({ wakeDue: [], overdue: [] }),
    ...over,
  });
const step = (d: D, s: StartStepName, over: Partial<DayDeps> = {}, item?: string) =>
  runStep(sdeps(d, over), s, who2, { item });

/** A day-end log that follows the harness clock (the harness clock moves, a fixed one would not). */
const liveLog = (d: D) => new ActionLog(`${d.stateDir}/actions.jsonl`, () => d.h.ctx.clock());

Deno.test("day end -> day start: every kind of work of the predecessor is issued once, to the NEW session", async () => {
  const d = await daySetup();
  try {
    const log = liveLog(d);
    const o9 = "o9";
    const issue = (
      id: string,
      kind: IssuedEvent["kind"],
      extra: Partial<Omit<IssuedEvent, "type" | "id" | "kind" | "issued_at">> = {},
    ) =>
      log.issue({
        id,
        role: "orchestrator",
        session: o9,
        kind,
        commands: [],
        accepts: ["ok"],
        input: {},
        ...extra,
      });
    const scene = (id: string, f: string) =>
      recordScene(log, {
        id,
        session: o9,
        kind: "reversible_scene",
        scene: { f },
        facts: { note: `facts of ${id}` },
        answers: ["A", "B"],
      });

    // ---- what the predecessor o9 leaves behind (seven kinds) ----
    // a pending RULE_REVIEW: its judge was answered, and an open RULE_REVIEW action is issued for it
    await scene("sc-old", "old");
    await issue("j-old", "WORK", { task: "sc-old", detail: "judge" });
    await log.sceneRouted({
      scene: "sc-old",
      session: o9,
      by: "llm",
      outcome: "A",
      action: "j-old",
    });
    await log.done("j-old", "A");
    await issue("rr-1", "RULE_REVIEW", {
      task: "j-old",
      detail: "judge:j-old",
      accepts: ["rule", "no_rule"],
    });
    // an open judge, an unrouted scene
    await scene("sc-j", "j");
    await issue("j-open", "WORK", {
      task: "sc-j",
      detail: "judge",
      accepts: ["A", "B", "none_of_these"],
    });
    await scene("sc-u", "u");
    // an open RECEIVE of a human turn typed in o9
    await addTurn(d.stateDir, "turn-r", o9, 10, "hash-r");
    await issue("rcv-1", "RECEIVE", { detail: "turn-r", refs: ["turn-r"] });
    // an open ASK for an `other` turn, and one more pending `other` turn
    await log.receiveOther({ action: "a-oth", session: o9, turn: "turn-a" });
    const k = await ruleKey("receive_other", { turn: "turn-a" });
    await issue("ask-1", "ASK", {
      detail: "turn-a",
      accepts: ["filled", "precedent_hit"],
      input: {
        ask: {
          turn: "turn-a",
          at: at(1),
          kind: "receive_other",
          key: k.key,
          key_text: k.key_text,
          text_hash: null,
          options: ["A", "B"],
          approval: false,
        },
      },
    });
    await log.receiveOther({ action: "a-oth2", session: o9, turn: "turn-q" });
    // an open DISPATCH of a task still in the queue
    d.fake.add({ id: "t-1" });
    await issue("dsp-1", "DISPATCH", {
      task: "t-1",
      detail: "w-new",
      commands: ["baton dispatch t-1"],
    });

    // the predecessor is registered with a live handle: it must never be woken for any of it
    await d.registry.upsert({
      id: o9,
      runtime: "fake",
      handle: "h-o9",
      cwd: "/w",
      env: {},
      model: "opus",
      agent_definition: "orchestrator",
      role: "orchestrator",
      state: "working",
    });
    d.runtime.states.set("h-o9", "idle");

    // ---- the day end (o1), E6 writes the handoff from the log ----
    await dayEnd(d);
    const handoff = await d.readJson("handoff.json") as HandoffFile;
    const kinds = new Set(handoff.items.map((i) => i.kind));
    for (
      const kind of [
        "pending_review",
        "open_judge",
        "unrouted_scene",
        "open_receive",
        "open_ask",
        "pending_other",
        "open_dispatch",
      ]
    ) assert(kinds.has(kind as never), `${kind} is in the handoff: ${[...kinds]}`);

    // ---- the day start by the NEW session o2 ----
    const seen: { kind: string; ref: string }[] = [];
    const next = async () => {
      const r = await nextAs(d, "o2");
      const a = [...(await log.actions()).values()].find((x) => x.id === r.p.id)!;
      return { r, a };
    };
    // S1..S7, then S8: the first consumed item adopts o9 (a RECEIVE is offered at once: it outranks)
    let guard = 0;
    while ((await d.day()).phase !== "Running" && guard++ < 80) {
      const { r, a } = await next();
      if (a.kind === "RECEIVE") {
        seen.push({ kind: "RECEIVE", ref: a.detail! });
        await log.done(a.id, "other");
        continue;
      }
      assert(r.head.startsWith("ACTION RUN day:"), r.head);
      const out = await d.runLine(r.p);
      assertEquals(out.code, 0, out.errs.join("\n"));
    }
    assertEquals((await d.day()).phase, "Running");
    // the adoption is ONE event, and o9's open actions were closed `superseded`
    const events = await log.events();
    // (the day-end session o1 and the predecessor o9, one event each)
    assertEquals(events.filter((e) => e.type === "session_adopt").length, 2);
    assertEquals([...adoptedSessions(events, "o2")].sort(), ["o1", "o2", "o9"]);
    const acts = await log.actions();
    for (const id of ["rr-1", "j-open", "rcv-1", "ask-1", "dsp-1"]) {
      assertEquals(acts.get(id)?.result, "superseded", id);
    }
    // every item consumed `open` (taken over)
    const h = await d.readJson("handoff.json") as HandoffFile;
    assert(h.items.every((i) => i.consumed), "all consumed");

    // ---- the ordinary order, to the NEW session ----
    let sawDispatch = false;
    for (let i = 0; i < 40 && !sawDispatch; i++) {
      const { r, a } = await next();
      assertEquals(a.session, "o2");
      if (a.kind === "WAIT") break;
      seen.push({ kind: a.kind, ref: a.detail ?? a.task ?? "" });
      if (a.kind === "DISPATCH") {
        sawDispatch = true;
        break;
      }
      // complete it the cheapest way (the handlers are covered by their own tests)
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
      void r;
    }
    const order = seen.map((s) => `${s.kind} ${s.ref}`);
    // the order: RECEIVE (during S8) > RULE_REVIEW > judge > its review > judge > its review > ASK > DISPATCH
    assertEquals(order[0], "RECEIVE turn-r");
    assertEquals(order[1], "RULE_REVIEW judge:j-old");
    assertEquals(order[2], "WORK judge");
    assertEquals(seen[2].ref, "judge");
    assertEquals(seen.map((s) => s.kind), [
      "RECEIVE",
      "RULE_REVIEW",
      "WORK",
      "RULE_REVIEW",
      "WORK",
      "RULE_REVIEW",
      "ASK",
      "ASK",
      "DISPATCH",
    ]);
    // the asks are for the two `other` turns, once each; the DISPATCH is for the queued task
    const issuedToO2 = [...(await log.actions()).values()].filter((x) => x.session === "o2");
    assertEquals(
      issuedToO2.filter((x) => x.kind === "ASK").map((x) => x.detail).sort(),
      ["turn-a", "turn-q"],
    );
    const disp = issuedToO2.find((x) => x.kind === "DISPATCH");
    assertEquals(disp?.task, "t-1");
    // nothing is issued twice: one RECEIVE per turn, one judge per scene, one ASK per turn
    const keyOf = (x: { kind: string; task?: string; detail?: string }) =>
      `${x.kind}|${x.task ?? ""}|${
        x.kind === "RULE_REVIEW" ? x.detail : x.kind === "WORK" ? "" : x.detail ?? ""
      }`;
    const keys = issuedToO2.filter((x) => x.kind !== "RUN" && x.kind !== "WAIT").map(keyOf);
    assertEquals(new Set(keys).size, keys.length, keys.join("\n"));
    // the judges are the two scenes, each once
    assertEquals(
      issuedToO2.filter((x) => x.kind === "WORK").map((x) => x.task).sort(),
      ["sc-j", "sc-u"],
    );

    // ---- the predecessor is not woken, and decides nothing ----
    const before = d.runtime.notifies.length;
    await d.tick();
    assert(!d.runtime.notifies.slice(before).includes("h-o9"), "the predecessor is never notified");
    const p = await nextAs(d, o9);
    assert(p.head.startsWith("ACTION WAIT") || p.head.startsWith("ACTION STOP"), p.head);
    assertEquals(
      [...(await log.actions()).values()].filter((x) => x.session === o9 && !x.done_at).length,
      0,
    );
  } finally {
    await d.cleanup();
  }
});

Deno.test("S8: a transfer that cannot be done truthfully fails closed (a gate already opened by the ASK)", async () => {
  const d = await daySetup();
  try {
    const log = liveLog(d);
    await dayEnd(d);
    const b = await beginStart(sdeps(d), who2);
    assertEquals(b.kind, "started");
    await log.issue({
      id: "ask-g",
      role: "orchestrator",
      session: "o9",
      kind: "ASK",
      detail: "turn-g",
      commands: [],
      accepts: ["filled"],
      input: {},
    });
    await log.exec({ id: "ask-g", session: "o9", command: "gate open g-1", ok: true });
    await writeHandoff(d.stateDir, {
      version: 1,
      record: "older",
      written_at: "2026-12-01T00:00:00Z",
      items: [{
        id: "open_ask:ask-g",
        kind: "open_ask",
        ref: "ask-g",
        next_action: "x",
        consumed: false,
      }],
    });
    for (const s of ["s1", "s2", "s3", "s4", "s5", "s6", "s7"] as StartStepName[]) {
      for (let i = 0; i < 10 && (await d.day()).phase === s.toUpperCase(); i++) {
        const o = await step(d, s);
        assert(o.ok, `${s}: ${o.error}`);
      }
    }
    const out = await step(d, "s8");
    assert(!out.ok && out.error!.includes("already opened its gate"), out.error);
    assertEquals((await d.day()).phase, "S8");
    assertEquals(((await d.readJson("handoff.json")) as HandoffFile).items[0].consumed, false);
    assertEquals((await log.events()).filter((e) => e.type === "session_adopt").length, 0);
    assertEquals((await log.actions()).get("ask-g")?.done_at, undefined);
  } finally {
    await d.cleanup();
  }
});

// ---- the held task of a gone holder ------------------------------------------------------------------

/** Held tasks in the fake store, read and released the way the CLI wires them. */
function fakeTasks(d: D) {
  const calls: string[] = [];
  const info = (id: string) => {
    const t = d.fake.tasks.get(id);
    return Promise.resolve(
      !t ? { status: "missing" as const, holder: "none" as const, assignee: "" } : {
        status: t.status === "Closed" ? "closed" as const : "open" as const,
        holder: (t.assignee ? "worker" : "none") as "worker" | "none",
        assignee: t.assignee,
      },
    );
  };
  const release = (id: string, holder: string) => {
    calls.push(`${id}:${holder}`);
    const t = d.fake.tasks.get(id)!;
    if (t.assignee !== holder) return Promise.reject(new Error("stale"));
    t.status = "Open";
    t.assignee = "";
    t.holder = "none";
    return Promise.resolve();
  };
  return { calls, taskInfo: info, releaseTask: release };
}

async function heldSetup(
  workers: {
    id: string;
    l6: "working" | "stopped" | "retired" | "none";
    adapter: "idle" | "absent";
  }[],
) {
  const d = await daySetup();
  await dayEnd(d);
  const b = await beginStart(sdeps(d), who2);
  assertEquals(b.kind, "started");
  const items: HandoffFile["items"] = [];
  for (const w of workers) {
    if (w.l6 !== "none") await d.addWorker(w.id, w.adapter, w.l6);
    d.fake.add({ id: `t-${w.id}`, status: "Hooked", holder: "worker", assignee: w.id });
    items.push({
      id: `held_task:t-${w.id}`,
      kind: "held_task",
      ref: `t-${w.id}`,
      next_action: "x",
      consumed: false,
    });
  }
  await writeHandoff(d.stateDir, {
    version: 1,
    record: "older",
    written_at: "2026-12-01T00:00:00Z",
    items,
  });
  return d;
}

const toS8 = async (d: D, over: Partial<DayDeps> = {}) => {
  for (const s of ["s1", "s2", "s3", "s4", "s5", "s6", "s7"] as StartStepName[]) {
    for (let i = 0; i < 12 && (await d.day()).phase === s.toUpperCase(); i++) {
      const o = await step(d, s, over);
      assert(o.ok, `${s}: ${o.error}`);
    }
  }
  assertEquals((await d.day()).phase, "S8");
};

Deno.test("S8 held_task: S6 gave up (failed x3), a retired holder and a holder not in L6 are reclaimed; a live holder is untouched", async () => {
  const d = await heldSetup([
    { id: "wx", l6: "stopped", adapter: "absent" }, // S6 resumes it three times and fails
    { id: "wr", l6: "retired", adapter: "absent" },
    { id: "wn", l6: "none", adapter: "absent" }, // not registered in L6
    { id: "wl", l6: "working", adapter: "idle" }, // alive
  ]);
  try {
    d.runtime.resumeFails.add("wx");
    const t = fakeTasks(d);
    await toS8(d, t);
    assertEquals(d.runtime.resumes.filter((r) => r === "wx").length, 3);
    for (let i = 0; i < 6 && (await d.day()).phase === "S8"; i++) {
      const o = await step(d, "s8", t);
      assert(o.ok, o.error);
    }
    assertEquals((await d.day()).phase, "S9");
    assertEquals(t.calls.sort(), ["t-wn:wn", "t-wr:wr", "t-wx:wx"]);
    const held = (id: string) => d.fake.tasks.get(id)!;
    for (const id of ["t-wx", "t-wr", "t-wn"]) {
      assertEquals([held(id).status, held(id).assignee], ["Open", ""], id);
    }
    assertEquals([held("t-wl").status, held("t-wl").assignee], ["Hooked", "wl"]);
    const listed = (await d.fake.forSession("o2").listUnassignedOpen!()).map((x) => x.id).sort();
    assertEquals(listed, ["t-wn", "t-wr", "t-wx"]);
    const h = await d.readJson("handoff.json") as HandoffFile;
    assert(h.items.every((i) => i.consumed && i.outcome === "open"));
    // every reclaim is an L1 exec recorded BEFORE the write (and its completion after it)
    const rec = (await d.day()).record!;
    for (const id of ["t-wx", "t-wr", "t-wn"]) {
      assertEquals((await d.execs(`day s8 ${rec} held_task:${id} reclaim`)).length, 2); // reclaim + reclaimed
    }
    assertEquals((await d.execs(`day s8 ${rec} held_task:t-wl reclaim`)).length, 0);
  } finally {
    await d.cleanup();
  }
});

Deno.test("S8 held_task: a crash between the L1 record and the write is retried once; the released task is dispatched", async () => {
  const d = await heldSetup([{ id: "wr", l6: "retired", adapter: "absent" }]);
  try {
    const t = fakeTasks(d);
    await toS8(d, t);
    const rec = (await d.day()).record!;
    let crash = true;
    const flaky = {
      ...t,
      releaseTask: (id: string, holder: string) => {
        if (crash) return Promise.reject(new Error("crash before the write"));
        return t.releaseTask(id, holder);
      },
    };
    const first = await step(d, "s8", flaky);
    assert(!first.ok && first.error!.includes("stays at S8"), first.error);
    // the intent is recorded, the task is still held, the item is not consumed
    assertEquals((await d.execs(`day s8 ${rec} held_task:t-wr reclaim`)).length, 1);
    assertEquals(d.fake.tasks.get("t-wr")!.assignee, "wr");
    assertEquals(((await d.readJson("handoff.json")) as HandoffFile).items[0].consumed, false);
    crash = false;
    const second = await step(d, "s8", flaky);
    assert(second.ok, second.error);
    // one intent exec (not two), one completion, one release
    assertEquals((await d.execs(`day s8 ${rec} held_task:t-wr reclaim`)).length, 2);
    assertEquals(t.calls, ["t-wr:wr"]);
    assertEquals(d.fake.tasks.get("t-wr")!.assignee, "");
    // the same task read again by a retry that finds it already free is not released a second time
    const h = await d.readJson("handoff.json") as HandoffFile;
    assertEquals(h.items[0].outcome, "open");
    // on to a running day: the ordinary decision of the day-start session dispatches the task
    for (let i = 0; i < 6 && (await d.day()).phase !== "Running"; i++) {
      const r = await nextAs(d, "o2");
      assert(r.head.startsWith("ACTION RUN day:"), r.head);
      const out = await d.runLine(r.p);
      assertEquals(out.code, 0, out.errs.join("\n"));
    }
    assertEquals((await d.day()).phase, "Running");
    const disp = await nextAs(d, "o2");
    assertEquals(disp.p.kind, "DISPATCH", disp.lines.join("\n"));
    assertEquals(disp.p.task, "t-wr");
  } finally {
    await d.cleanup();
  }
});

Deno.test("S8 held_task: the holder is read again right before the write (resumed meanwhile: left alone); a store that cannot release fails closed", async () => {
  const d = await heldSetup([{ id: "wa", l6: "stopped", adapter: "absent" }]);
  try {
    const t = fakeTasks(d);
    await toS8(d, { ...t, runtime: d.runtime });
    // the holder comes back (started by hand) between the first read and the write
    let reads = 0;
    const resumes = {
      ...t,
      taskInfo: (id: string) => {
        if (++reads === 2) d.runtime.states.set("h-wa", "working");
        return t.taskInfo(id);
      },
    };
    const o = await step(d, "s8", resumes);
    assert(o.ok, o.error);
    assertEquals(t.calls, []);
    assertEquals(d.fake.tasks.get("t-wa")!.assignee, "wa");
    assertEquals(((await d.readJson("handoff.json")) as HandoffFile).items[0].outcome, "open");
  } finally {
    await d.cleanup();
  }
  // no way to release: fail closed, never consumed-but-stranded
  const e = await heldSetup([{ id: "wr", l6: "retired", adapter: "absent" }]);
  try {
    const t = fakeTasks(e);
    await toS8(e, t);
    const out = await step(e, "s8", { taskInfo: t.taskInfo, releaseTask: undefined });
    assert(!out.ok && out.error!.includes("cannot release"), out.error);
    assertEquals(((await e.readJson("handoff.json")) as HandoffFile).items[0].consumed, false);
    assertEquals(e.fake.tasks.get("t-wr")!.assignee, "wr");
  } finally {
    await e.cleanup();
  }
});
