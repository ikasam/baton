// Stage 2b: the gate flow end to end for the orchestrator (ASK -> gate -> the user's answer ->
// RULE_REVIEW -> rule -> a precedent hit), with a fake task store and a fake gate store. The real
// gate store against bd is covered in gate_store_test.ts.

import { assert, assertEquals } from "./deps.ts";
import { AuditStore } from "../src/audit/audit.ts";
import { ActionLog, type LogEvent } from "../src/log/actions.ts";
import { pendingReview } from "../src/core/review.ts";
import { SessionRegistry } from "../src/log/sessions.ts";
import {
  type GatePort,
  handleAskDone,
  handleRuleReviewDone,
  receiveAnswer,
} from "../src/request/gate_flow.ts";
import { acquireDirLock } from "../src/log/lock.ts";
import { releaseAway, writeLifecycleStop } from "../src/request/lifecycle_write.ts";
import { ruleKey } from "../src/rules/key.ts";
import { RuleStore } from "../src/rules/store.ts";
import { FakeRuntime, FakeStore, harness, lastJson } from "./dispatch_support.ts";
import { addTurn, FakeGates } from "./gate_flow_support.ts";
import { tempDir } from "./scratch_db.ts";

const ASK_FILE = JSON.stringify({
  decide: "How to treat the user's last message",
  why: "No result token fits and no rule decides it",
  effects: ["Treat it as a new feature request", "Treat it as a question to answer"],
  recommend: { option: "A", reason: "it names a deliverable" },
});
const REVIEW_FILE = JSON.stringify({
  condition: "a message with the same text",
  scope: "the orchestrator's receive step",
  exceptions: "none",
  outcome: "treat it as a new feature request",
  reason: "the user chose A",
});

async function setup(gates: FakeGates = new FakeGates()) {
  const stateDir = await tempDir();
  const registry = new SessionRegistry(`${stateDir}/sessions.json`);
  const runtime = new FakeRuntime(registry);
  const fake = new FakeStore();
  const h = harness({
    stateDir,
    beadsDir: "/beads",
    makeStore: (o) => fake.forSession(o.session),
    runtime,
  });
  h.ctx.makeGateStore = () => gates;
  h.ctx.gateLock = { pollMs: 2, polls: 2000 };
  const log = new ActionLog(`${stateDir}/actions.jsonl`, () => new Date(Date.UTC(2026, 11, 3)));
  const next = async () => {
    const r = await h.cli("next", "--as", "orchestrator", "--session", "o1");
    assertEquals(r.code, 0, r.errs.join("\n"));
    return { head: r.lines[0], p: lastJson(r.lines), lines: r.lines, errs: r.errs };
  };
  const done = (id: string, result: string, ...rest: string[]) =>
    h.cli("done", id, "--result", result, ...rest);
  const file = async (name: string, text: string) => {
    const p = `${stateDir}/${name}`;
    await Deno.writeTextFile(p, text);
    return p;
  };
  const events = (): Promise<LogEvent[]> => log.events();
  const kinds = async (t: string) => (await events()).filter((e) => e.type === t);
  return {
    stateDir,
    registry,
    runtime,
    fake,
    gates,
    h,
    log,
    next,
    done,
    file,
    events,
    kinds,
    rules: new RuleStore(`${stateDir}/rules.json`),
    cleanup: () => Deno.remove(stateDir, { recursive: true }),
  };
}
type S = Awaited<ReturnType<typeof setup>>;

/** A human turn that the agent classifies `other`; returns after the `receive_other` record. */
async function otherTurn(s: S, key: string, minute: number, hash: string) {
  await addTurn(s.stateDir, key, "o1", minute, hash);
  const r = await s.next();
  assert(r.head.startsWith(`ACTION RECEIVE ${key}`), r.head);
  const d = await s.done(r.p.id, "other");
  assertEquals(d.code, 0, d.errs.join("\n"));
}

/** other turn -> ASK -> filled: returns the gate id and the ASK id. */
async function openGate(s: S, key = "t1", minute = 0, hash = "h1") {
  await otherTurn(s, key, minute, hash);
  const ask = await s.next();
  assert(ask.head.startsWith(`ACTION ASK ${key}`), ask.head);
  const f = await s.file(`ask-${ask.p.id}.json`, ASK_FILE);
  const d = await s.done(ask.p.id, "filled", "--file", f);
  assertEquals(d.code, 0, d.errs.join("\n"));
  const gate = [...s.gates.recs.keys()].at(-1)!;
  return { gate, askId: ask.p.id };
}

/** A human turn answering the gate: RECEIVE -> `answer:<gate> --answer <token>`. */
async function answerTurn(s: S, gate: string, key: string, minute: number, token: string) {
  await addTurn(s.stateDir, key, "o1", minute, `ans-${key}`);
  const r = await s.next();
  assert(r.head.startsWith(`ACTION RECEIVE ${key}`), r.head);
  return await s.done(r.p.id, `answer:${gate}`, "--answer", token);
}

Deno.test("the whole flow: other -> miss -> ASK -> gate -> answer -> RULE_REVIEW -> rule -> a hit with no gate", async () => {
  const s = await setup();
  try {
    await otherTurn(s, "t1", 0, "h1");
    // precedent miss: an ASK, with the lookup logged (R4)
    const ask = await s.next();
    assertEquals(ask.p.kind, "ASK");
    assertEquals(ask.p.accepts, ["filled", "precedent_hit"]);
    assertEquals(ask.p.detail, "t1");
    const prec = await s.kinds("precedent");
    assertEquals(prec.length, 1);
    assert(prec[0].type === "precedent" && !prec[0].hit && prec[0].kind === "receive_other");
    assert(prec[0].type === "precedent" && prec[0].action === ask.p.id, "lookup names the ASK");
    assert(ask.lines.some((l) => l.includes("Write a JSON file")), ask.lines.join("\n"));
    // the open ASK is re-printed after a fresh (logged) lookup that misses again
    const again = await s.next();
    assertEquals(again.p.id, ask.p.id);
    assertEquals((await s.kinds("precedent")).length, 2);

    const f = await s.file("ask.json", ASK_FILE);
    const d = await s.done(ask.p.id, "filled", "--file", f);
    assertEquals(d.code, 0, d.errs.join("\n"));
    assertEquals(s.gates.creates, 1);
    const g = s.gates.recs.get("g-1")!;
    assertEquals(g.createdBy, `ASK:${ask.p.id}`);
    assertEquals(g.template.kind, "receive_other");
    assertEquals(g.template.options, ["A", "B"]);
    // the turn is handled (pendingOther is empty), the ASK is closed, a gate waits: WAIT gate
    const w = await s.next();
    assertEquals(w.p.kind, "WAIT");
    assertEquals(w.p.detail, "gate:g-1");
    // R14: the snapshot names the open gate
    const issued = (await s.events()).filter((e) => e.type === "issued").at(-1)!;
    assert(issued.type === "issued");
    assertEquals((issued.input as { gate: { open: string[] } }).gate.open, ["g-1"]);

    // the user answers A in chat: RECEIVE answer:<gate> --answer A
    const ans = await answerTurn(s, "g-1", "t2", 5, "A");
    assertEquals(ans.code, 0, ans.errs.join("\n"));
    assertEquals(s.gates.recs.get("g-1")!.answer, "A");
    const closed = await s.kinds("gate_closed");
    assertEquals(closed.length, 1);
    assert(closed[0].type === "gate_closed" && closed[0].token === "A");
    assert(closed[0].type === "gate_closed" && closed[0].source === "baton");

    // the review is next, and re-printed while open
    const rr = await s.next();
    assertEquals(rr.p.kind, "RULE_REVIEW");
    assertEquals(rr.p.task, "g-1");
    assertEquals(rr.p.detail, "gate:g-1");
    assertEquals(rr.p.accepts, ["rule", "no_rule"]);
    assertEquals((await s.next()).p.id, rr.p.id);
    const rf = await s.file("review.json", REVIEW_FILE);
    const rd = await s.done(rr.p.id, "rule", "--file", rf);
    assertEquals(rd.code, 0, rd.errs.join("\n"));
    const rules = await s.rules.list();
    assertEquals(rules.length, 1);
    assertEquals(rules[0].created_by, rr.p.id);
    assertEquals(rules[0].source, "gate");
    assertEquals(s.gates.reviews("g-1").length, 1);
    assertEquals(pendingReview(await s.events()), []);

    // the same scene again: a precedent HIT writes no gate and starts no review (R4)
    await otherTurn(s, "t3", 10, "h1");
    const after = await s.next();
    assertEquals(after.p.kind, "WAIT");
    assertEquals(s.gates.creates, 1, "no second gate");
    const prec2 = await s.kinds("precedent");
    // ask next, the re-offer, the lookup of `done filled`, and this hit
    assertEquals(prec2.length, 4);
    assert(prec2[3].type === "precedent" && prec2[3].hit && prec2[3].rule === rules[0].id);
    const handled = (await s.events()).filter((e) =>
      e.type === "exec" && e.command === "receive_other_handled t3"
    );
    assertEquals(handled.length, 1);
    assert(
      handled[0].type === "exec" &&
        handled[0].detail === JSON.stringify({ rule: rules[0].id, outcome: rules[0].outcome }),
    );
    // the rule outcome is shown, once, without issuing an action
    const line = `turn t3 settled by rule ${rules[0].id}: ${rules[0].outcome}`;
    const shown = after.lines.join("\n").split("\n");
    assertEquals(shown.filter((l) => l === line).length, 1, after.lines.join("\n"));
    assertEquals(pendingReview(await s.events()), []);
    // once settled, it is not looked up again, and the line is not printed again
    const nextAgain = await s.next();
    assertEquals(nextAgain.lines.join("\n").includes("settled by rule"), false);
    assertEquals((await s.kinds("precedent")).length, 4);
  } finally {
    await s.cleanup();
  }
});

Deno.test("one RECEIVE answers one gate: a retry naming another gate or token is refused, the same one completes", async () => {
  const s = await setup();
  try {
    const g1 = (await openGate(s, "t1", 0, "h1")).gate;
    // a second, independent gate (another scene)
    const g2 = (await openGate(s, "t2", 3, "h2")).gate;
    assert(g1 !== g2);
    await addTurn(s.stateDir, "t3", "o1", 6, "ans-t3");
    const r = await s.next();
    assert(r.head.startsWith("ACTION RECEIVE t3"), r.head);
    // the first attempt answers g1 with A, then the process dies before the action is closed
    const a = (await s.log.openAction("o1"))!;
    assertEquals(a.id, r.p.id);
    const first = await receiveAnswer({ log: s.log, gates: s.gates }, a, g1, "A");
    assert(first.ok, JSON.stringify(first));
    assertEquals(s.gates.recs.get(g1)!.answer, "A");
    // a retry of the SAME action with another gate is refused and g2 stays open
    const bad = await s.done(r.p.id, `answer:${g2}`, "--answer", "B");
    assertEquals(bad.code, 1);
    assert(bad.errs.join("\n").includes("one turn answers one gate"), bad.errs.join("\n"));
    assertEquals(s.gates.recs.get(g2)!.answer, undefined);
    // another token for the same gate is refused too (the gate was answered A)
    assertEquals((await s.done(r.p.id, `answer:${g1}`, "--answer", "B")).code, 1);
    assertEquals((await s.kinds("gate_closed")).length, 1);
    // another classification of the same turn is refused too: `other` would leave the answered
    // turn pending for another ASK, `new_request` would create a request
    for (const result of ["other", "away", "return", `comment:${g1}`]) {
      const x = await s.done(r.p.id, result);
      assertEquals(x.code, 1, result);
      assert(x.errs.join("\n").includes("already answered a gate"), x.errs.join("\n"));
    }
    const nr = await s.done(
      r.p.id,
      "new_request",
      "--criteria",
      "c",
      "--due",
      "2026-12-31T00:00:00Z",
    );
    assertEquals(nr.code, 1);
    assertEquals((await s.events()).filter((e) => e.type === "receive_other").length, 2);
    // the same gate and token completes the action
    assertEquals((await s.done(r.p.id, `answer:${g1}`, "--answer", "A")).code, 0);
    assertEquals((await s.kinds("gate_closed")).length, 1);
  } finally {
    await s.cleanup();
  }
});

Deno.test("a RECEIVE naming an already answered gate with another token records no intent and can be corrected", async () => {
  const s = await setup();
  try {
    const g1 = (await openGate(s, "t1", 0, "h1")).gate;
    const g2 = (await openGate(s, "t2", 3, "h2")).gate;
    // g1 was answered A by an earlier turn
    assertEquals((await answerTurn(s, g1, "t3", 6, "A")).code, 0);
    // a later turn wrongly names g1 again with B: refused, no intent, nothing changes
    await addTurn(s.stateDir, "t4", "o1", 9, "ans-t4");
    const r = await s.next();
    assert(r.head.startsWith("ACTION RECEIVE t4") || r.p.kind === "RULE_REVIEW", r.head);
    // the pending review of g1 comes first (RECEIVE still wins over it: find the RECEIVE)
    const recv = r.p.kind === "RECEIVE" ? r.p : null;
    assert(recv, `expected RECEIVE first, got ${r.p.kind}`);
    const bad = await s.done(recv.id, `answer:${g1}`, "--answer", "B");
    assertEquals(bad.code, 1);
    assert(bad.errs.join("\n").includes("already answered"), bad.errs.join("\n"));
    const intents = (await s.events()).filter((e) =>
      e.type === "exec" && e.id === recv.id && e.command.startsWith("gate answer ")
    );
    assertEquals(intents.length, 0, "no intent for an answer that never happened");
    // corrected to the other gate: works
    assertEquals((await s.done(recv.id, `answer:${g2}`, "--answer", "B")).code, 0);
    assertEquals(s.gates.recs.get(g2)!.answer, "B");
  } finally {
    await s.cleanup();
  }
});

Deno.test("an approval gate: free text leaves it open, accepted tokens posted once, RECEIVE stays open", async () => {
  const s = await setup();
  try {
    // an approval gate (created through the store, as an ASK of an approval kind would)
    const { key_text } = await ruleKey("merge_approval", { pr: 7 });
    const o = await s.gates.open({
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
    const gate = o.view.id;
    await addTurn(s.stateDir, "t1", "o1", 0, "free");
    const r = await s.next();
    const bad = await s.done(r.p.id, `answer:${gate}`, "--answer", "sure, go ahead");
    assertEquals(bad.code, 1);
    assert(bad.errs.join("\n").includes("approve, reject"), bad.errs.join("\n"));
    assertEquals(s.gates.recs.get(gate)!.state, "open");
    // a second attempt posts nothing more
    await s.done(r.p.id, `answer:${gate}`, "--answer", "yes please");
    assertEquals(
      s.gates.recs.get(gate)!.comments.filter((c) => c.includes("answered only with")).length,
      1,
    );
    // no reference, no review: the gate was not answered; the RECEIVE is still the open action
    assertEquals((await s.kinds("receive_ref")).length, 0);
    assertEquals(pendingReview(await s.events()), []);
    assertEquals((await s.next()).p.id, r.p.id);
    // the agent reclassifies the turn as a comment on the gate: it closes
    const c = await s.done(r.p.id, `comment:${gate}`);
    assertEquals(c.code, 0, c.errs.join("\n"));
    assertEquals(s.gates.recs.get(gate)!.state, "open");
  } finally {
    await s.cleanup();
  }
});

Deno.test("answer:<gate> needs --answer; --answer is for answers only; a non-approval gate takes free text as a comment", async () => {
  const s = await setup();
  try {
    const { gate } = await openGate(s);
    await addTurn(s.stateDir, "t2", "o1", 5, "reply");
    const r = await s.next();
    const none = await s.done(r.p.id, `answer:${gate}`);
    assertEquals(none.code, 1);
    assert(none.errs.join("\n").includes("--answer"));
    const stray = await s.done(r.p.id, "comment:t-9", "--answer", "A");
    assertEquals(stray.code, 1);
    const text = await s.done(r.p.id, `answer:${gate}`, "--answer", "maybe both");
    assertEquals(text.code, 1);
    assert(text.errs.join("\n").includes(`comment:${gate}`), text.errs.join("\n"));
    assertEquals(s.gates.recs.get(gate)!.state, "open");
    assertEquals(
      s.gates.recs.get(gate)!.comments.length,
      0,
      "no accepted-token note on a non-approval gate",
    );
    assertEquals((await s.kinds("receive_ref")).length, 0);
    const ok = await s.done(r.p.id, `answer:${gate}`, "--answer", "B");
    assertEquals(ok.code, 0, ok.errs.join("\n"));
    assertEquals(s.gates.recs.get(gate)!.answer, "B");
  } finally {
    await s.cleanup();
  }
});

Deno.test("a gate closed outside baton is synced once (external, token unknown) and reviewed", async () => {
  const s = await setup();
  try {
    const { gate } = await openGate(s);
    s.gates.externalClose(gate);
    const rr = await s.next();
    assertEquals(rr.p.kind, "RULE_REVIEW");
    assertEquals(rr.p.task, gate);
    const closed = await s.kinds("gate_closed");
    assertEquals(closed.length, 1);
    assert(closed[0].type === "gate_closed");
    assertEquals([closed[0].source, closed[0].token, closed[0].gate], [
      "external",
      "unknown",
      gate,
    ]);
    // synced lazily and idempotently: more nexts add nothing
    await s.next();
    await s.next();
    assertEquals((await s.kinds("gate_closed")).length, 1);
    const rd = await s.done(rr.p.id, "no_rule");
    assertEquals(rd.code, 0, rd.errs.join("\n"));
    assertEquals(s.gates.reviews(gate).length, 1);
    assertEquals((await s.rules.list()).length, 0);
    assertEquals((await s.next()).p.kind, "WAIT");
    assertEquals((await s.kinds("gate_closed")).length, 1);
  } finally {
    await s.cleanup();
  }
});

Deno.test("a task-store outage: RECEIVE and the stop still issue, and next does not fail", async () => {
  const s = await setup();
  try {
    await openGate(s);
    s.gates.down = true;
    // no turn, no stop: next degrades (warning, recorded), it does not throw
    const w = await s.next();
    assertEquals(w.p.kind, "WAIT");
    assert(w.errs.join("\n").includes("could not be read"), w.errs.join("\n"));
    assert((await s.events()).some((e) => e.type === "exec" && e.command === "gate_sync" && !e.ok));
    // RECEIVE is decided before any gate read
    await addTurn(s.stateDir, "t2", "o1", 5, "x");
    const before = s.gates.reads;
    const r = await s.next();
    assertEquals(r.p.kind, "RECEIVE");
    assertEquals(s.gates.reads, before);
    await s.done(r.p.id, "comment:t-1");
    // the stop too: no read at all
    await writeLifecycleStop(s.stateDir, "away");
    const st = await s.next();
    assertEquals(st.p.kind, "STOP");
    assertEquals(s.gates.reads, before);
  } finally {
    await s.cleanup();
  }
});

Deno.test("RULE_REVIEW preempts DISPATCH but not RECEIVE or the stop; no second ASK while it is pending", async () => {
  const s = await setup();
  try {
    const { gate } = await openGate(s);
    s.fake.add({ id: "t-1" });
    // a second `other` turn waits while the first gate's answer is under review
    await otherTurn(s, "t3", 6, "h2");
    const ans = await answerTurn(s, gate, "t2", 7, "A");
    assertEquals(ans.code, 0, ans.errs.join("\n"));
    // review pending: RULE_REVIEW wins over the DISPATCH of t-1 and over the ASK of t3
    const rr = await s.next();
    assertEquals(rr.p.kind, "RULE_REVIEW");
    // a new human turn is still received first
    await addTurn(s.stateDir, "t4", "o1", 20, "more");
    const recv = await s.next();
    assertEquals(recv.p.kind, "RECEIVE");
    await s.done(recv.p.id, "comment:t-1");
    // the open review was not closed by that; it comes back
    assertEquals((await s.next()).p.id, rr.p.id);
    // the stop outranks the review
    await writeLifecycleStop(s.stateDir, "away");
    assertEquals((await s.next()).p.kind, "STOP");
    assertEquals(
      (await s.kinds("precedent")).length,
      2,
      "no new lookup while a review is pending (the ASK's next and its done)",
    );
    assertEquals(
      [...(await s.log.actions()).values()].filter((a) => a.kind === "ASK").length,
      1,
      "no second ASK",
    );
    // finish the review (the stop does not block done)
    const rf = await s.file("review.json", REVIEW_FILE);
    const rd = await s.done(rr.p.id, "rule", "--file", rf);
    assertEquals(rd.code, 0, rd.errs.join("\n"));
    // release the stop: the ASK of t3 (a miss: another scene) comes before the dispatch of t-1
    await releaseAway(s.stateDir);
    const a3 = await s.next();
    assertEquals(a3.p.kind, "ASK");
    assertEquals(a3.p.detail, "t3");
  } finally {
    await s.cleanup();
  }
});

Deno.test("an open ASK never blocks RECEIVE; it is re-offered after; done is refused while a review is pending", async () => {
  const s = await setup();
  try {
    await otherTurn(s, "t1", 0, "h1");
    const ask = await s.next();
    assertEquals(ask.p.kind, "ASK");
    await addTurn(s.stateDir, "t2", "o1", 3, "next");
    const recv = await s.next();
    assertEquals(recv.p.kind, "RECEIVE");
    await s.done(recv.p.id, "comment:t-1");
    const back = await s.next();
    assertEquals(back.p.id, ask.p.id, "the same ASK again, not a new one");
    assertEquals((await s.kinds("precedent")).length, 2, "the re-offer looked the key up again");
    // a review becomes due (an unrelated gate closed outside baton) while the ASK is open
    const o = await s.gates.open({
      action: "ASK-old",
      template: {
        decide: "d",
        why: "w",
        effects: ["a", "b"],
        recommend: { option: "A", reason: "r" },
        options: ["A", "B"],
        approval: false,
        kind: "receive_other",
        key_text: (await ruleKey("receive_other", { text_hash: "zz" })).key_text,
      },
    });
    assert(o.ok);
    await s.log.exec({ id: null, session: "o1", command: `gate open ${o.view.id}`, ok: true });
    s.gates.externalClose(o.view.id);
    const rr = await s.next();
    assertEquals(rr.p.kind, "RULE_REVIEW");
    const f = await s.file("ask.json", ASK_FILE);
    const refused = await s.done(ask.p.id, "filled", "--file", f);
    assertEquals(refused.code, 1);
    assert(refused.errs.join("\n").includes("RULE_REVIEW is pending"), refused.errs.join("\n"));
    assertEquals(s.gates.creates, 1, "only the unrelated gate exists");
    // after the review the ASK is offered again and works
    await s.done(rr.p.id, "no_rule");
    const again = await s.next();
    assertEquals(again.p.id, ask.p.id);
    assertEquals((await s.done(ask.p.id, "filled", "--file", f)).code, 0);
    assertEquals(s.gates.creates, 2);
  } finally {
    await s.cleanup();
  }
});

Deno.test("ASK done: validation, no second gate on retry, a lost create reply is completed", async () => {
  const s = await setup();
  try {
    await otherTurn(s, "t1", 0, "h1");
    const ask = await s.next();
    // a bad file: refused, the action stays open, nothing created
    const bad = await s.file("bad.json", JSON.stringify({ decide: "x" }));
    assertEquals((await s.done(ask.p.id, "filled", "--file", bad)).code, 1);
    const leak = await s.file(
      "leak.json",
      JSON.stringify({ ...JSON.parse(ASK_FILE), why: "see /" + "Users/someone/secret" }),
    );
    assertEquals((await s.done(ask.p.id, "filled", "--file", leak)).code, 1);
    const clash = await s.file(
      "clash.json",
      JSON.stringify({ ...JSON.parse(ASK_FILE), kind: "x" }),
    );
    assertEquals((await s.done(ask.p.id, "filled", "--file", clash)).code, 1);
    assertEquals(s.gates.creates, 0);
    assertEquals((await s.done(ask.p.id, "filled")).code, 1); // no file
    // the reply of the create is lost: the retry finds the gate by the ASK id
    const f = await s.file("ask.json", ASK_FILE);
    s.gates.loseCreateReply = true;
    const lost = await s.done(ask.p.id, "filled", "--file", f);
    assertEquals(lost.code, 1);
    assertEquals(s.gates.creates, 1);
    const ok = await s.done(ask.p.id, "filled", "--file", f);
    assertEquals(ok.code, 0, ok.errs.join("\n"));
    assertEquals(s.gates.creates, 1, "never a second gate");
    // and a repeat of the finished done
    const rep = await s.done(ask.p.id, "filled", "--file", f);
    assertEquals(rep.code, 0);
    assert(rep.lines[0].startsWith("already recorded"));
  } finally {
    await s.cleanup();
  }
});

/** An ActionLog whose next `exec` calls fail: an L1 append that does not happen. */
class FlakyLog extends ActionLog {
  failExec = 0;
  override async exec(e: Parameters<ActionLog["exec"]>[0]): Promise<void> {
    if (this.failExec > 0) {
      this.failExec--;
      throw new Error("append failed");
    }
    await super.exec(e);
  }
}

Deno.test("crash windows: gate created but the L1 append failed; rule written but the action not closed", async () => {
  const s = await setup();
  try {
    await otherTurn(s, "t1", 0, "h1");
    const ask = await s.next();
    const a = (await s.log.actions()).get(ask.p.id)!;
    const f = await s.file("ask.json", ASK_FILE);
    const flaky = new FlakyLog(
      `${s.stateDir}/actions.jsonl`,
      () => new Date(Date.UTC(2026, 11, 3)),
    );
    flaky.failExec = 1;
    const deps = {
      log: flaky,
      gates: s.gates,
      rules: s.rules,
      readFile: (p: string) => Deno.readTextFile(p),
    };
    let threw = false;
    try {
      await handleAskDone(deps, a, f);
    } catch {
      threw = true;
    }
    assert(threw);
    assertEquals(s.gates.creates, 1);
    // the retry (through the CLI) completes only the missing records
    const ok = await s.done(ask.p.id, "filled", "--file", f);
    assertEquals(ok.code, 0, ok.errs.join("\n"));
    assertEquals(s.gates.creates, 1);
    const execs = (await s.events()).filter((e) => e.type === "exec" && e.id === ask.p.id);
    assertEquals(execs.map((e) => e.type === "exec" && e.command), [
      `gate open g-1`,
      `receive_other_handled t1`,
    ]);

    // the answer, then the review: the rule is written, the action is not closed, the retry completes
    await answerTurn(s, "g-1", "t2", 5, "A");
    const rr = await s.next();
    const ra = (await s.log.actions()).get(rr.p.id)!;
    const rf = await s.file("review.json", REVIEW_FILE);
    const rdeps = {
      log: s.log,
      gates: s.gates,
      rules: s.rules,
      readFile: (p: string) => Deno.readTextFile(p),
    };
    const first = await handleRuleReviewDone(rdeps, ra, "rule", rf);
    assert(first.ok);
    assertEquals((await s.rules.list()).length, 1);
    // the action is still open and the review still pending
    assertEquals((await s.next()).p.id, rr.p.id);
    const retry = await s.done(rr.p.id, "rule", "--file", rf);
    assertEquals(retry.code, 0, retry.errs.join("\n"));
    assertEquals((await s.rules.list()).length, 1, "the rule is written once");
    assertEquals(s.gates.reviews("g-1").length, 1, "the review is posted once");
    assertEquals(
      (await s.events()).filter((e) => e.type === "exec" && e.command.startsWith("rule_review"))
        .length,
      1,
    );
    assertEquals(pendingReview(await s.events()), []);
  } finally {
    await s.cleanup();
  }
});

Deno.test("RULE_REVIEW files: caps, local paths and secrets are refused; the action stays open", async () => {
  const s = await setup();
  try {
    const { gate } = await openGate(s);
    await answerTurn(s, gate, "t2", 5, "A");
    const rr = await s.next();
    const mk = (over: Record<string, string>) =>
      s.file("r.json", JSON.stringify({ ...JSON.parse(REVIEW_FILE), ...over }));
    const overs: Record<string, string>[] = [
      { condition: "x".repeat(301) },
      { scope: "in /" + "Users/me/work" },
      { reason: "token ghp_" + "a".repeat(30) },
      { outcome: "line one\nline two" },
    ];
    for (const over of overs) {
      const r = await s.done(rr.p.id, "rule", "--file", await mk(over));
      assertEquals(r.code, 1, JSON.stringify(over));
    }
    const missing = await s.done(rr.p.id, "rule");
    assertEquals(missing.code, 1);
    assertEquals((await s.rules.list()).length, 0);
    assertEquals(s.gates.reviews(gate).length, 0);
    // a file for no_rule may carry only a reason
    const extra = await s.file("nr.json", JSON.stringify({ condition: "x" }));
    assertEquals((await s.done(rr.p.id, "no_rule", "--file", extra)).code, 1);
    const reason = await s.file("nr2.json", JSON.stringify({ reason: "one-off decision" }));
    assertEquals((await s.done(rr.p.id, "no_rule", "--file", reason)).code, 0);
    assertEquals(s.gates.reviews(gate).length, 1);
  } finally {
    await s.cleanup();
  }
});

Deno.test("a rule store that cannot be read holds the ASK back: a WAIT that says so, no gate", async () => {
  const s = await setup();
  try {
    await otherTurn(s, "t1", 0, "h1");
    await Deno.writeTextFile(`${s.stateDir}/rules.json`, "not json");
    const w = await s.next();
    assertEquals(w.p.kind, "WAIT");
    assertEquals(w.p.detail, "rule_store_unavailable");
    assertEquals((await s.kinds("precedent")).length, 0);
    assertEquals(s.gates.creates, 0);
    await Deno.remove(`${s.stateDir}/rules.json`);
    assertEquals((await s.next()).p.kind, "ASK");
  } finally {
    await s.cleanup();
  }
});

Deno.test("the tick (notify path) is read-only: no precedent logged, no gate_closed written", async () => {
  const s = await setup();
  try {
    const { gate } = await openGate(s);
    await otherTurn(s, "t3", 10, "h-fresh");
    s.gates.externalClose(gate);
    await s.registry.upsert({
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
    s.runtime.states.set("h-o1", "idle");
    const before = await s.events();
    const t = await s.h.cli("tick", "--claude-dir", `${s.stateDir}/claude`);
    assertEquals(t.code, 0, t.errs.join("\n"));
    const after = await s.events();
    const added = after.slice(before.length);
    assertEquals(added.filter((e) => e.type === "precedent" || e.type === "gate_closed"), []);
    assertEquals(
      added.filter((e) => e.type === "exec" && e.command.startsWith("receive_other_handled")),
      [],
    );
    // `next` then does both, once
    assertEquals((await s.next()).p.kind, "RULE_REVIEW");
    assertEquals((await s.kinds("gate_closed")).length, 1);
  } finally {
    await s.cleanup();
  }
});

async function idleOrchestrator(s: S) {
  await s.registry.upsert({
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
  s.runtime.states.set("h-o1", "idle");
}
const tickOnce = async (s: S) => {
  const t = await s.h.cli("tick", "--claude-dir", `${s.stateDir}/claude`);
  assertEquals(t.code, 0, t.errs.join("\n"));
};

Deno.test("the tick wakes an idle orchestrator for an ASK, once per decision; a later RULE_REVIEW wakes it again", async () => {
  const s = await setup();
  try {
    await otherTurn(s, "t1", 0, "h1");
    await idleOrchestrator(s);
    await tickOnce(s);
    assertEquals(s.runtime.notifies, ["h-o1"]);
    await tickOnce(s);
    assertEquals(s.runtime.notifies, ["h-o1"], "the same pending ASK is not notified again");
    const ask = await s.next();
    assertEquals(ask.p.kind, "ASK");
    const f = await s.file("ask.json", ASK_FILE);
    assertEquals((await s.done(ask.p.id, "filled", "--file", f)).code, 0);
    const gate = [...s.gates.recs.keys()].at(-1)!;
    // the process exits between recording the answer and pulling its review
    const a = await answerTurn(s, gate, "t2", 5, "A");
    assertEquals(a.code, 0, a.errs.join("\n"));
    await tickOnce(s);
    assertEquals(s.runtime.notifies, ["h-o1", "h-o1"], "a new decision is notified");
    await tickOnce(s);
    assertEquals(s.runtime.notifies.length, 2);
    const delivered = (await s.events()).filter((e) => e.type === "delivery");
    assertEquals(delivered.map((e) => e.type === "delivery" ? e.decision : ""), [
      "ASK t1",
      `RULE_REVIEW ${gate}`,
    ]);
  } finally {
    await s.cleanup();
  }
});

Deno.test("the tick wakes an idle orchestrator for a pending RULE_REVIEW, read-only", async () => {
  const s = await setup();
  try {
    const { gate } = await openGate(s);
    const a = await answerTurn(s, gate, "t2", 5, "A");
    assertEquals(a.code, 0, a.errs.join("\n"));
    await idleOrchestrator(s);
    const before = (await s.events()).length;
    await tickOnce(s);
    assertEquals(s.runtime.notifies, ["h-o1"]);
    const added = (await s.events()).slice(before);
    assertEquals(
      added.filter((e) =>
        e.type === "precedent" || e.type === "gate_closed" || e.type === "issued"
      ),
      [],
    );
    assertEquals((await s.next()).p.kind, "RULE_REVIEW");
  } finally {
    await s.cleanup();
  }
});

Deno.test("a gate closed outside baton wakes the orchestrator before any gate_closed is written", async () => {
  const s = await setup();
  try {
    const { gate } = await openGate(s);
    s.gates.externalClose(gate);
    await idleOrchestrator(s);
    await tickOnce(s);
    assertEquals(s.runtime.notifies, ["h-o1"]);
    assertEquals((await s.kinds("gate_closed")).length, 0, "the notify path writes nothing");
    await tickOnce(s);
    assertEquals(s.runtime.notifies.length, 1, "once per decision");
    assertEquals((await s.next()).p.kind, "RULE_REVIEW");
    assertEquals((await s.kinds("gate_closed")).length, 1);
  } finally {
    await s.cleanup();
  }
});

Deno.test("a stopped orchestrator is not woken for a pending ASK", async () => {
  const s = await setup();
  try {
    await otherTurn(s, "t1", 0, "h1");
    await idleOrchestrator(s);
    await s.registry.upsert({ ...(await s.registry.get("o1"))!, state: "stopped" });
    await tickOnce(s);
    assertEquals(s.runtime.notifies, []);
  } finally {
    await s.cleanup();
  }
});

// ---- stage 3: lock, an ASK whose own gate was closed outside, review order, layering ----------

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** postReview that checks, yields, then adds: the check-then-add of the real store. */
class SlowGates extends FakeGates {
  override async postReview(id: string, text: string) {
    const r = this.recs.get(id)!;
    const had = r.comments.includes(text);
    await sleep(15);
    if (!had) r.comments.push(text);
    return { ok: true as const, view: (await this.get(id))!, posted: !had };
  }
}

Deno.test("two concurrent `done <ASK> filled` make exactly one gate and both finish", async () => {
  const s = await setup();
  try {
    await otherTurn(s, "t1", 0, "h1");
    const ask = await s.next();
    const f = await s.file("ask.json", ASK_FILE);
    const [r1, r2] = await Promise.all([
      s.done(ask.p.id, "filled", "--file", f),
      s.done(ask.p.id, "filled", "--file", f),
    ]);
    assertEquals([r1.code, r2.code], [0, 0], [...r1.errs, ...r2.errs].join("\n"));
    assertEquals(s.gates.creates, 1, "one gate for one ASK");
    assertEquals(s.gates.recs.size, 1);
    assertEquals((await s.log.actions()).get(ask.p.id)?.result, "filled");
    const execs = (await s.events()).filter((e) => e.type === "exec" && e.id === ask.p.id);
    assertEquals(execs.length, 2, "one `gate open` and one handled record");
  } finally {
    await s.cleanup();
  }
});

Deno.test("a gate lock that cannot be taken writes nothing and says so", async () => {
  const s = await setup();
  try {
    await otherTurn(s, "t1", 0, "h1");
    const ask = await s.next();
    const f = await s.file("ask.json", ASK_FILE);
    // a live holder (this very process) that never releases
    const release = await acquireDirLock({
      dir: `${s.stateDir}/locks/gate.lock`,
      what: "test holder",
    });
    s.h.ctx.gateLock = { pollMs: 1, polls: 3 };
    try {
      const d = await s.done(ask.p.id, "filled", "--file", f);
      assertEquals(d.code, 1);
      assert(d.errs.join("\n").includes("gate lock could not be taken"), d.errs.join("\n"));
      assertEquals(s.gates.creates, 0);
      assertEquals((await s.log.actions()).get(ask.p.id)?.done_at, undefined);
    } finally {
      await release();
    }
  } finally {
    await s.cleanup();
  }
});

Deno.test("two concurrent RULE_REVIEW done post the review once and write the rule once", async () => {
  const slow = new SlowGates();
  const s = await setup(slow);
  try {
    const { gate } = await openGate(s);
    await answerTurn(s, gate, "t2", 5, "A");
    const rr = await s.next();
    const rf = await s.file("review.json", REVIEW_FILE);
    const [r1, r2] = await Promise.all([
      s.done(rr.p.id, "rule", "--file", rf),
      s.done(rr.p.id, "rule", "--file", rf),
    ]);
    assertEquals(
      [r1.code, r2.code].filter((c) => c === 0).length >= 1,
      true,
      [...r1.errs, ...r2.errs].join("\n"),
    ); // the loser is superseded or a no-op
    assertEquals(slow.reviews(gate).length, 1, "one review comment");
    assertEquals((await s.rules.list()).length, 1);
    // the same race without the lock posts twice: the test does exercise the window
    const text = "baton RULE_REVIEW probe";
    const posts = await Promise.all([slow.postReview(gate, text), slow.postReview(gate, text)]);
    assertEquals(posts.filter((p) => p.posted).length, 2);
  } finally {
    await s.cleanup();
  }
});

Deno.test("an ASK whose gate was created, then closed outside baton, still completes and creates no second gate", async () => {
  const s = await setup();
  try {
    // an earlier gate was opened (so closures are synced); the one under test is the second
    await openGate(s, "t0", 0, "h0");
    await otherTurn(s, "t1", 1, "h1");
    const ask = await s.next();
    const a = (await s.log.actions()).get(ask.p.id)!;
    const f = await s.file("ask.json", ASK_FILE);
    const flaky = new FlakyLog(
      `${s.stateDir}/actions.jsonl`,
      () => new Date(Date.UTC(2026, 11, 3)),
    );
    flaky.failExec = 1; // crash after the gate was created, before `gate open` and handled
    let threw = false;
    try {
      await handleAskDone(
        { log: flaky, gates: s.gates, rules: s.rules, readFile: (p) => Deno.readTextFile(p) },
        a,
        f,
      );
    } catch {
      threw = true;
    }
    assert(threw);
    assertEquals(s.gates.creates, 2);
    s.gates.externalClose("g-2"); // the user `bd close`d it
    // next syncs gate_closed: a review is pending, the ASK is still open
    const rr = await s.next();
    assertEquals(rr.p.kind, "RULE_REVIEW");
    assertEquals((await s.log.actions()).get(ask.p.id)?.done_at, undefined);
    // the retry completes the missing records, creates nothing, closes the action
    const d = await s.done(ask.p.id, "filled", "--file", f);
    assertEquals(d.code, 0, d.errs.join("\n"));
    assertEquals(s.gates.creates, 2, "never a second gate for the ASK");
    assertEquals((await s.log.actions()).get(ask.p.id)?.result, "filled");
    const execs = (await s.events()).filter((e) => e.type === "exec" && e.id === ask.p.id);
    assertEquals(execs.map((e) => e.type === "exec" && e.command), [
      "gate open g-2",
      "receive_other_handled t1",
    ]);
    // the turn is settled, and the review of that closure is separate and still pending
    assertEquals((await s.next()).p.kind, "RULE_REVIEW");
    const rd = await s.done(rr.p.id, "no_rule");
    assertEquals(rd.code, 0, rd.errs.join("\n"));
    assertEquals((await s.next()).p.kind, "WAIT");
    // and a repeat of the finished done changes nothing
    assertEquals(
      (await s.done(ask.p.id, "filled", "--file", f)).lines[0].startsWith("already"),
      true,
    );
    assertEquals(s.gates.creates, 2);
  } finally {
    await s.cleanup();
  }
});

Deno.test("RULE_REVIEW checks key, rule store and premise before posting: a refusal writes nothing, the retry posts once", async () => {
  const s = await setup();
  try {
    const { gate } = await openGate(s);
    await answerTurn(s, gate, "t2", 5, "A");
    const rr = await s.next();
    const rf = await s.file("review.json", REVIEW_FILE);
    // a malformed rules.json: refused before any comment
    await Deno.writeTextFile(`${s.stateDir}/rules.json`, "garbage");
    const bad = await s.done(rr.p.id, "rule", "--file", rf);
    assertEquals(bad.code, 1);
    assert(bad.errs.join("\n").includes("rule store cannot be read"), bad.errs.join("\n"));
    assertEquals(s.gates.reviews(gate).length, 0, "nothing posted");
    assertEquals(pendingReview(await s.events()).length, 1);
    await Deno.remove(`${s.stateDir}/rules.json`);
    // a gate with no usable key: refused before any comment
    const keyless: GatePort = {
      open: (i) => s.gates.open(i),
      get: async (id) => ({ ...(await s.gates.get(id))!, key: "" }),
      list: () => s.gates.list(),
      answer: (i, t, a) => s.gates.answer(i, t, a),
      postAccepted: (i) => s.gates.postAccepted(i),
      postReview: (i, t) => s.gates.postReview(i, t),
    };
    const a = (await s.log.actions()).get(rr.p.id)!;
    const out = await handleRuleReviewDone(
      { log: s.log, gates: keyless, rules: s.rules, readFile: (p) => Deno.readTextFile(p) },
      a,
      "rule",
      rf,
    );
    assert(!out.ok && out.error.includes("no usable key"));
    assertEquals(s.gates.reviews(gate).length, 0, "nothing posted");
    // the advised retry posts the one comment and writes the rule
    const ok = await s.done(rr.p.id, "rule", "--file", rf);
    assertEquals(ok.code, 0, ok.errs.join("\n"));
    assertEquals(s.gates.reviews(gate).length, 1);
    assertEquals((await s.rules.list()).length, 1);
  } finally {
    await s.cleanup();
  }
});

Deno.test("a rule is never written for a gate whose template was edited after it was answered", async () => {
  const s = await setup();
  try {
    const { gate } = await openGate(s);
    await answerTurn(s, gate, "t2", 5, "A");
    const rr = await s.next();
    const rf = await s.file("review.json", REVIEW_FILE);
    // the stored template is edited between the answer and the review
    s.gates.recs.get(gate)!.tampered = true;
    const bad = await s.done(rr.p.id, "rule", "--file", rf);
    assertEquals(bad.code, 1);
    assert(bad.errs.join("\n").includes("no longer matches the scene"), bad.errs.join("\n"));
    assertEquals((await s.rules.list()).length, 0, "no rule");
    assertEquals(s.gates.reviews(gate).length, 0, "nothing posted");
    // no_rule is still possible, and an otherwise intact gate closed outside baton may get a rule
    assertEquals((await s.done(rr.p.id, "no_rule")).code, 0);
  } finally {
    await s.cleanup();
  }
});

Deno.test("an intact gate closed outside baton still gets its rule", async () => {
  const s = await setup();
  try {
    const { gate } = await openGate(s);
    s.gates.recs.get(gate)!.external = true;
    s.gates.recs.get(gate)!.status = "closed";
    await s.next(); // syncs the external closure and raises the review
    const rr = await s.next();
    assertEquals(rr.p.kind, "RULE_REVIEW");
    const rf = await s.file("review.json", REVIEW_FILE);
    const ok = await s.done(rr.p.id, "rule", "--file", rf);
    assertEquals(ok.code, 0, ok.errs.join("\n"));
    assertEquals((await s.rules.list()).length, 1);
  } finally {
    await s.cleanup();
  }
});

// ---- PR 8 round 1: a rule written while an ASK is open; a review that is committed first -------

/** A rule for the `other` scene of text hash `hash`, written the way a RULE_REVIEW would. */
async function addOtherRule(s: S, hash: string, by = "rr-x") {
  const k = await ruleKey("receive_other", { text_hash: hash });
  return await s.rules.addRule({
    key: k.key,
    key_text: k.key_text,
    kind: "receive_other",
    condition: "same text",
    scope: "receive",
    exceptions: "none",
    outcome: "treat it as a feature request",
    source: "gate",
  }, by);
}

const handledOf = async (s: S, turn: string) =>
  (await s.events()).filter((e) =>
    e.type === "exec" && e.command === `receive_other_handled ${turn}`
  );

/** A human turn of an allowlisted slash command: the audit record carries `command` / `arg`. */
async function commandTurn(s: S, key: string, minute: number, hash: string, arg: string) {
  await new AuditStore(s.stateDir).append([{
    type: "human_turn",
    key,
    session: "o1",
    at: new Date(Date.UTC(2026, 11, 1, 0, minute)).toISOString(),
    text_hash: hash,
    source: "user",
    request: null,
    command: "/herdr-tab-orchestration",
    arg,
  }]);
  const r = await s.next();
  assert(r.head.startsWith(`ACTION RECEIVE ${key}`), r.head);
  const d = await s.done(r.p.id, "other");
  assertEquals(d.code, 0, d.errs.join("\n"));
}

Deno.test("a slash-command turn is settled by a {command, arg} rule; its text hash is the second key (bt-rcq.53)", async () => {
  const s = await setup();
  try {
    // the first turn of the command with this argument: no rule, an ASK whose key is {command, arg}
    await commandTurn(s, "t1", 0, "h1", "中断");
    const ask = await s.next();
    assertEquals(ask.p.kind, "ASK");
    const want = await ruleKey("receive_other", {
      command: "/herdr-tab-orchestration",
      arg: "中断",
    });
    const stored = (await s.log.actions()).get(ask.p.id)!.input as { ask: { key: string } };
    assertEquals(stored.ask.key, want.key);
    // the answer is a rule on that key (as a RULE_REVIEW writes it)
    const rule = await s.rules.addRule({
      key: want.key,
      key_text: want.key_text,
      kind: "receive_other",
      condition: "skill command pause",
      scope: "receive",
      exceptions: "none",
      outcome: "already handled",
      source: "gate",
    }, "rr-x");
    // the open ASK is settled by it on the next `next`
    const n = await s.next();
    assertEquals(n.p.kind, "WAIT");
    assertEquals(s.gates.creates, 0);
    // a repeat of the command with another text hash (another day's wording): settled, no ASK
    await commandTurn(s, "t2", 10, "h2", "中断");
    const after = await s.next();
    assertEquals(after.p.kind, "WAIT");
    assert(
      after.lines.join("\n").includes(`turn t2 settled by rule ${rule.id}`),
      after.lines.join("\n"),
    );
    // another argument word is another key: not settled
    await commandTurn(s, "t3", 20, "h3", "再開");
    assertEquals((await s.next()).p.kind, "ASK");
    // a turn with no command fields keeps the text hash key only, so the rule does not touch it
    await otherTurn(s, "t4", 30, "h4");
    const plain = await s.next();
    assertEquals(plain.p.kind, "ASK");
  } finally {
    await s.cleanup();
  }
});

Deno.test("a rule on the text hash still settles a slash-command turn (the second key) (bt-rcq.53)", async () => {
  const s = await setup();
  try {
    const rule = await addOtherRule(s, "h5");
    await commandTurn(s, "t1", 0, "h5", "再開");
    const n = await s.next();
    assertEquals(n.p.kind, "WAIT");
    assert(n.lines.join("\n").includes(`turn t1 settled by rule ${rule.id}`), n.lines.join("\n"));
  } finally {
    await s.cleanup();
  }
});

Deno.test("an open ASK is re-checked against the rule store in `next`: a hit settles the turn once and closes the ASK", async () => {
  const s = await setup();
  try {
    await otherTurn(s, "t1", 0, "h1");
    const ask = await s.next();
    assertEquals(ask.p.kind, "ASK");
    const rule = await addOtherRule(s, "h1");
    const n = await s.next();
    assertEquals(n.p.kind, "WAIT");
    assertEquals(s.gates.creates, 0, "no gate for a settled decision");
    const rec = (await s.log.actions()).get(ask.p.id)!;
    assertEquals(rec.result, "precedent_hit");
    const prec = (await s.kinds("precedent")).at(-1)!;
    assert(prec.type === "precedent" && prec.hit && prec.rule === rule.id);
    assert(prec.type === "precedent" && prec.action === ask.p.id);
    const line = `turn t1 settled by rule ${rule.id}: ${rule.outcome}`;
    assertEquals(
      n.lines.join("\n").split("\n").filter((l) => l === line).length,
      1,
      n.lines.join("\n"),
    );
    const h = await handledOf(s, "t1");
    assertEquals(h.length, 1);
    assert(
      h[0].type === "exec" &&
        h[0].detail === JSON.stringify({ rule: rule.id, outcome: rule.outcome }),
    );
    // nothing is settled or printed twice
    const again = await s.next();
    assertEquals(again.lines.join("\n").includes("settled by rule"), false);
    assertEquals((await handledOf(s, "t1")).length, 1);
    // the late `done filled` of the closed ASK is a no-op, not an error
    const f = await s.file("ask.json", ASK_FILE);
    const late = await s.done(ask.p.id, "filled", "--file", f);
    assertEquals(late.code, 0, late.errs.join("\n"));
    assertEquals(s.gates.creates, 0);
    // the agent cannot report the baton-only result itself
    assertEquals((await s.done(ask.p.id, "precedent_hit")).code, 0, "already recorded");
  } finally {
    await s.cleanup();
  }
});

Deno.test("done <ASK> re-checks the precedent under the lock before creating a gate; a crash before the close is completed", async () => {
  const s = await setup();
  try {
    await otherTurn(s, "t1", 0, "h1");
    const ask = await s.next();
    const f = await s.file("ask.json", ASK_FILE);
    const rule = await addOtherRule(s, "h1");
    // the agent cannot name the baton-only result
    const direct = await s.done(ask.p.id, "precedent_hit");
    assertEquals(direct.code, 1);
    // a crash after the settlement, before the close
    class FlakyDone extends ActionLog {
      fail = true;
      override async done(id: string, result: string): Promise<void> {
        if (this.fail) {
          this.fail = false;
          throw new Error("append failed");
        }
        await super.done(id, result);
      }
    }
    const flaky = new FlakyDone(
      `${s.stateDir}/actions.jsonl`,
      () => new Date(Date.UTC(2026, 11, 3)),
    );
    const a = (await s.log.actions()).get(ask.p.id)!;
    let threw = false;
    try {
      await handleAskDone(
        {
          log: flaky,
          gates: s.gates,
          rules: s.rules,
          readFile: (p) => Deno.readTextFile(p),
        },
        a,
        f,
      );
    } catch {
      threw = true;
    }
    assert(threw);
    assertEquals(s.gates.creates, 0);
    assertEquals((await handledOf(s, "t1")).length, 1);
    assertEquals((await s.log.actions()).get(ask.p.id)?.done_at, undefined);
    // the retry closes it with the baton result and settles nothing again
    const ok = await s.done(ask.p.id, "filled", "--file", f);
    assertEquals(ok.code, 0, ok.errs.join("\n"));
    assertEquals((await s.log.actions()).get(ask.p.id)?.result, "precedent_hit");
    assertEquals((await handledOf(s, "t1")).length, 1);
    assertEquals(s.gates.creates, 0);
    const prec = (await s.kinds("precedent")).filter((e) =>
      e.type === "precedent" && e.action === ask.p.id
    );
    assert(
      prec.length >= 1 && prec.some((e) => e.type === "precedent" && e.hit && e.rule === rule.id),
    );
    // `next` prints the settlement once
    const n = await s.next();
    const line = `turn t1 settled by rule ${rule.id}: ${rule.outcome}`;
    assertEquals(
      n.lines.join("\n").split("\n").filter((l) => l === line).length,
      1,
      n.lines.join("\n"),
    );
    assertEquals((await s.next()).lines.join("\n").includes("settled by rule"), false);
    // a repeat of the finished done
    const rep = await s.done(ask.p.id, "filled", "--file", f);
    assertEquals(rep.code, 0);
    assert(rep.lines[0].startsWith("already recorded"));
  } finally {
    await s.cleanup();
  }
});

Deno.test("two concurrent `done <ASK> filled` on a settled decision create no gate and settle once", async () => {
  const s = await setup();
  try {
    await otherTurn(s, "t1", 0, "h1");
    const ask = await s.next();
    const f = await s.file("ask.json", ASK_FILE);
    await addOtherRule(s, "h1");
    const [r1, r2] = await Promise.all([
      s.done(ask.p.id, "filled", "--file", f),
      s.done(ask.p.id, "filled", "--file", f),
    ]);
    assertEquals([r1.code, r2.code], [0, 0], [...r1.errs, ...r2.errs].join("\n"));
    assertEquals(s.gates.creates, 0);
    assertEquals((await handledOf(s, "t1")).length, 1);
    assertEquals((await s.log.actions()).get(ask.p.id)?.result, "precedent_hit");
    assertEquals(
      (await s.events()).filter((e) => e.type === "done" && e.id === ask.p.id).length,
      1,
      "closed once",
    );
  } finally {
    await s.cleanup();
  }
});

/** A pending gate review: returns the RULE_REVIEW action, ready for `done`. */
async function reviewReady(s: S) {
  const { gate } = await openGate(s);
  await answerTurn(s, gate, "t2", 5, "A");
  const rr = await s.next();
  assertEquals(rr.p.kind, "RULE_REVIEW");
  return { gate, rr, action: (await s.log.actions()).get(rr.p.id)! };
}

const intents = async (s: S, id: string) =>
  (await s.events()).filter((e) =>
    e.type === "exec" && e.id === id && e.command.startsWith("rule_review ")
  );

Deno.test("RULE_REVIEW crash before the comment: the intent is recorded, a conflicting retry is refused, the same retry completes", async () => {
  const s = await setup();
  try {
    const { gate, rr, action } = await reviewReady(s);
    const rf = await s.file("review.json", REVIEW_FILE);
    const boom: GatePort = {
      open: (i) => s.gates.open(i),
      get: (id) => s.gates.get(id),
      list: () => s.gates.list(),
      answer: (i, t, a) => s.gates.answer(i, t, a),
      postAccepted: (i) => s.gates.postAccepted(i),
      postReview: () => Promise.reject(new Error("bd down")),
    };
    let threw = false;
    try {
      await handleRuleReviewDone(
        { log: s.log, gates: boom, rules: s.rules, readFile: (p) => Deno.readTextFile(p) },
        action,
        "rule",
        rf,
      );
    } catch {
      threw = true;
    }
    assert(threw);
    const [intent] = await intents(s, rr.p.id);
    assert(intent.type === "exec");
    const hash = intent.command.split(" ")[3];
    assert(/^[0-9a-f]{64}$/.test(hash), intent.command);
    assertEquals(intent.command.split(" ").slice(0, 3), ["rule_review", rr.p.id, "rule"]);
    assertEquals(s.gates.reviews(gate).length, 0);
    assertEquals((await s.rules.list()).length, 0);
    // no_rule: refused, names the committed result and hash, nothing posted or written
    const nr = await s.done(rr.p.id, "no_rule");
    assertEquals(nr.code, 1);
    assert(
      nr.errs.join("\n").includes("committed as rule") && nr.errs.join("\n").includes(hash),
      nr.errs.join("\n"),
    );
    // an edited file: refused the same way
    const edited = await s.file(
      "edited.json",
      JSON.stringify({ ...JSON.parse(REVIEW_FILE), outcome: "ignore it" }),
    );
    const ed = await s.done(rr.p.id, "rule", "--file", edited);
    assertEquals(ed.code, 1);
    assert(ed.errs.join("\n").includes(hash), ed.errs.join("\n"));
    assertEquals(s.gates.reviews(gate).length, 0);
    assertEquals((await s.rules.list()).length, 0);
    assertEquals((await intents(s, rr.p.id)).length, 1, "a refusal records nothing");
    // the identical retry completes the missing pieces once
    const ok = await s.done(rr.p.id, "rule", "--file", rf);
    assertEquals(ok.code, 0, ok.errs.join("\n"));
    assertEquals(s.gates.reviews(gate).length, 1);
    assertEquals((await s.rules.list()).length, 1);
    assertEquals((await intents(s, rr.p.id)).length, 1);
    assertEquals(pendingReview(await s.events()), []);
    assertEquals((await s.log.actions()).get(rr.p.id)?.result, "rule");
  } finally {
    await s.cleanup();
  }
});

Deno.test("RULE_REVIEW crash after the rule, before the close: no_rule and an edited file are refused, the same retry closes", async () => {
  const s = await setup();
  try {
    const { gate, rr, action } = await reviewReady(s);
    const rf = await s.file("review.json", REVIEW_FILE);
    const first = await handleRuleReviewDone(
      { log: s.log, gates: s.gates, rules: s.rules, readFile: (p) => Deno.readTextFile(p) },
      action,
      "rule",
      rf,
    );
    assert(first.ok);
    // the process died here: the action is open, the rule and the comment exist
    const before = await s.rules.list();
    assertEquals(before.length, 1);
    const nr = await s.done(rr.p.id, "no_rule");
    assertEquals(nr.code, 1);
    assert(nr.errs.join("\n").includes("committed as rule"), nr.errs.join("\n"));
    const edited = await s.file(
      "edited.json",
      JSON.stringify({ ...JSON.parse(REVIEW_FILE), reason: "changed my mind" }),
    );
    const ed = await s.done(rr.p.id, "rule", "--file", edited);
    assertEquals(ed.code, 1);
    assertEquals(s.gates.reviews(gate).length, 1, "no second review comment");
    assertEquals(await s.rules.list(), before, "the rule is untouched");
    assertEquals((await s.rules.lookup(before[0].key))?.status, "active");
    assertEquals((await s.log.actions()).get(rr.p.id)?.done_at, undefined);
    const ok = await s.done(rr.p.id, "rule", "--file", rf);
    assertEquals(ok.code, 0, ok.errs.join("\n"));
    assertEquals(s.gates.reviews(gate).length, 1);
    assertEquals((await s.rules.list()).length, 1);
    assertEquals((await intents(s, rr.p.id)).length, 1);
    assertEquals(pendingReview(await s.events()), []);
  } finally {
    await s.cleanup();
  }
});

Deno.test("RULE_REVIEW: a rule of this action with no intent record (older crash window) counts as committed `rule`", async () => {
  const s = await setup();
  try {
    const { gate, rr } = await reviewReady(s);
    const g = (await s.gates.get(gate))!;
    await s.rules.addRule({
      key: g.key,
      key_text: g.template!.key_text,
      kind: g.kind,
      condition: JSON.parse(REVIEW_FILE).condition,
      scope: JSON.parse(REVIEW_FILE).scope,
      exceptions: JSON.parse(REVIEW_FILE).exceptions,
      outcome: JSON.parse(REVIEW_FILE).outcome,
      source: "gate",
    }, rr.p.id);
    assertEquals((await intents(s, rr.p.id)).length, 0);
    const nr = await s.done(rr.p.id, "no_rule");
    assertEquals(nr.code, 1);
    assert(nr.errs.join("\n").includes("committed as rule"), nr.errs.join("\n"));
    const edited = await s.file(
      "edited.json",
      JSON.stringify({ ...JSON.parse(REVIEW_FILE), outcome: "ignore it" }),
    );
    assertEquals((await s.done(rr.p.id, "rule", "--file", edited)).code, 1);
    assertEquals(s.gates.reviews(gate).length, 0, "nothing posted by a refusal");
    assertEquals((await intents(s, rr.p.id)).length, 0);
    const rf = await s.file("review.json", REVIEW_FILE);
    const ok = await s.done(rr.p.id, "rule", "--file", rf);
    assertEquals(ok.code, 0, ok.errs.join("\n"));
    assertEquals(s.gates.reviews(gate).length, 1);
    assertEquals((await s.rules.list()).length, 1);
    assertEquals((await intents(s, rr.p.id)).length, 1);
    assertEquals(pendingReview(await s.events()), []);
  } finally {
    await s.cleanup();
  }
});

Deno.test("two concurrent RULE_REVIEW done with different results: one commits, the other is refused", async () => {
  const s = await setup(new SlowGates());
  try {
    const { gate, rr } = await reviewReady(s);
    const rf = await s.file("review.json", REVIEW_FILE);
    const [r1, r2] = await Promise.all([
      s.done(rr.p.id, "rule", "--file", rf),
      s.done(rr.p.id, "no_rule"),
    ]);
    assertEquals([r1.code, r2.code].filter((c) => c === 0).length, 1);
    assertEquals(s.gates.reviews(gate).length, 1);
    assertEquals((await intents(s, rr.p.id)).length, 1);
    const result = (await s.log.actions()).get(rr.p.id)?.result;
    assertEquals((await s.rules.list()).length, result === "rule" ? 1 : 0);
  } finally {
    await s.cleanup();
  }
});

Deno.test("layering: src/log imports nothing from src/rules (lookupLogged lives in src/rules)", async () => {
  for await (const e of Deno.readDir("src/log")) {
    if (!e.isFile || !e.name.endsWith(".ts")) continue;
    const text = await Deno.readTextFile(`src/log/${e.name}`);
    assert(!/from\s+"\.\.\/rules\//.test(text), `src/log/${e.name} imports src/rules`);
  }
  const mod = await import("../src/rules/lookup.ts");
  assertEquals(typeof mod.lookupLogged, "function");
});
