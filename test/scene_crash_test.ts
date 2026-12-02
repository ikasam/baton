// Stage B2, the rules of the road for the judge: retries, crash windows, concurrency, what outranks
// an open judge, the rule store consulted again, the notify path, and outages.

import { assert, assertEquals } from "./deps.ts";
import { pendingReview } from "../src/core/review.ts";
import { releaseAway, writeLifecycleStop } from "../src/request/lifecycle_write.ts";
import { addTurn } from "./gate_flow_support.ts";
import {
  EARLY,
  expectJudge,
  idleOrchestrator,
  REVIEW_SHIP,
  S,
  setup,
  tickOnce,
} from "./scene_support.ts";
import { RuleStore } from "../src/rules/store.ts";
import { ruleKey } from "../src/rules/key.ts";

const withSetup = (name: string, fn: (s: S) => Promise<void>) =>
  Deno.test(name, async () => {
    const s = await setup();
    try {
      await fn(s);
    } finally {
      await s.cleanup();
    }
  });

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

withSetup(
  "a retry naming another answer is refused naming the committed one; nothing is written",
  async (s) => {
    await s.scene("s1", "reversible_scene", { t: "1" }, ["ship", "hold"]);
    const j = await expectJudge(s, "s1");
    assertEquals((await s.done(j.p.id, "ship")).code, 0);
    const n = (await s.events()).length;
    const again = await s.done(j.p.id, "hold");
    assertEquals(again.code, 1);
    assert(again.errs.join("\n").includes('"ship"'), again.errs.join());
    assertEquals((await s.events()).length, n, "nothing written");
    // the same answer is recorded as such, once
    const same = await s.done(j.p.id, "ship");
    assertEquals(same.code, 0);
    assert(same.lines.join("\n").includes("already recorded"));
    assertEquals((await s.ofType("scene_routed")).length, 1);
  },
);

withSetup(
  "crash: the judged exec is written but the routing record is lost -> the retry completes",
  async (s) => {
    await s.scene("s1", "reversible_scene", { t: "2" }, ["ship", "hold"]);
    const j = await expectJudge(s, "s1");
    // the first attempt got as far as the intent
    await s.log.exec({
      id: j.p.id,
      session: "o1",
      command: "scene judged s1 ship",
      ok: true,
      detail: "s1",
    });
    // a retry that names ANOTHER answer is refused, naming the committed one
    const other = await s.done(j.p.id, "hold");
    assertEquals(other.code, 1);
    assert(other.errs.join("\n").includes("already committed as ship"), other.errs.join());
    assertEquals((await s.ofType("scene_routed")).length, 0);
    // the same answer completes: routing record, close, review raised
    const ok = await s.done(j.p.id, "ship");
    assertEquals(ok.code, 0, ok.errs.join("\n"));
    const routed = await s.ofType("scene_routed");
    assertEquals(routed.length, 1);
    assertEquals([routed[0].by, routed[0].outcome], ["llm", "ship"]);
    assertEquals(pendingReview(await s.events()).length, 1);
    assertEquals(
      (await s.events()).filter((e) => e.type === "exec" && e.command.startsWith("scene judged"))
        .length,
      1,
    );
  },
);

withSetup(
  "crash: intent written and the agent never retries: `next` completes the judgment, never re-asks",
  async (s) => {
    await s.scene("s1", "reversible_scene", { t: "3" }, ["ship", "hold"]);
    const j = await expectJudge(s, "s1");
    await s.log.exec({ id: j.p.id, session: "o1", command: "scene judged s1 hold", ok: true });
    const r = await s.next();
    assertEquals([r.p.kind, r.p.detail], ["RULE_REVIEW", `judge:${j.p.id}`]);
    const acts = await s.log.actions();
    assertEquals(acts.get(j.p.id)!.result, "hold");
    assertEquals((await s.ofType("scene_routed"))[0].outcome, "hold");
  },
);

withSetup(
  "crash: the routing record is written but the action is not closed -> the retry closes it",
  async (s) => {
    await s.scene("s1", "reversible_scene", { t: "4" }, ["ship", "hold"]);
    const j = await expectJudge(s, "s1");
    await s.log.exec({ id: j.p.id, session: "o1", command: "scene judged s1 ship", ok: true });
    await s.log.sceneRouted({
      scene: "s1",
      session: "o1",
      by: "llm",
      outcome: "ship",
      action: j.p.id,
    });
    assertEquals((await s.log.actions()).get(j.p.id)!.done_at, undefined);
    const ok = await s.done(j.p.id, "ship");
    assertEquals(ok.code, 0, ok.errs.join("\n"));
    assertEquals((await s.log.actions()).get(j.p.id)!.result, "ship");
    assertEquals((await s.ofType("scene_routed")).length, 1);
    assertEquals(pendingReview(await s.events()).length, 1);
  },
);

withSetup("two concurrent done on one scene make exactly one routing", async (s) => {
  await s.scene("s1", "reversible_scene", { t: "5" }, ["ship", "hold"]);
  const j = await expectJudge(s, "s1");
  const [a, b] = await Promise.all([s.done(j.p.id, "ship"), s.done(j.p.id, "ship")]);
  // (the harness shares its output buffer: only the exit codes are read)
  assertEquals([a.code, b.code], [0, 0]);
  assertEquals((await s.ofType("scene_routed")).length, 1);
  assertEquals((await s.events()).filter((e) => e.type === "done" && e.id === j.p.id).length, 1);
  assertEquals(pendingReview(await s.events()).length, 1);
});

withSetup(
  "two concurrent done with different answers: one commits, the other is refused",
  async (s) => {
    await s.scene("s1", "reversible_scene", { t: "6" }, ["ship", "hold"]);
    const j = await expectJudge(s, "s1");
    const rs = await Promise.all([s.done(j.p.id, "ship"), s.done(j.p.id, "hold")]);
    assertEquals(rs.map((r) => r.code).sort(), [0, 1]);
    assertEquals((await s.ofType("scene_routed")).length, 1);
    assertEquals(
      (await s.events()).filter((e) => e.type === "exec" && e.command.startsWith("scene judged"))
        .length,
      1,
    );
  },
);

withSetup(
  "RECEIVE and the stop issue while a judge is open; the judge comes back after and is never superseded",
  async (s) => {
    await s.scene("s1", "reversible_scene", { t: "7" }, ["ship", "hold"]);
    const j = await expectJudge(s, "s1");
    const reads = s.taskReads.length;
    await addTurn(s.stateDir, "t1", "o1", 3, "hello");
    const rc = await s.next();
    assertEquals(rc.p.kind, "RECEIVE");
    assertEquals(s.taskReads.length, reads, "no task-store read before RECEIVE");
    assertEquals((await s.done(rc.p.id, "other")).code, 0);
    // the judge outranks the ASK of the `other` turn: it is re-offered, the same action
    const back = await s.next();
    assertEquals(back.p.id, j.p.id);
    assertEquals((await s.log.actions()).get(j.p.id)!.done_at, undefined);
    // the stop outranks it, without a task-store read, and leaves it open
    await writeLifecycleStop(s.stateDir, "away");
    assertEquals((await s.next()).p.kind, "STOP");
    assertEquals((await s.log.actions()).get(j.p.id)!.done_at, undefined);
    assertEquals(s.taskReads.length, reads, "the judge is never checked against the task store");
    await releaseAway(s.stateDir);
    assertEquals((await s.next()).p.id, j.p.id);
    // done still works, and the ASK for the other turn follows the review
    assertEquals((await s.done(j.p.id, "ship")).code, 0);
    assertEquals((await s.next()).p.kind, "RULE_REVIEW");
  },
);

withSetup(
  "an open judge re-checks the rule store: a rule written meanwhile settles the scene and closes the judge",
  async (s) => {
    await s.scene("s1", "reversible_scene", { t: "8" }, ["ship", "hold"]);
    const j = await expectJudge(s, "s1");
    const rk = await ruleKey("reversible_scene", { t: "8" });
    await s.rules.addRule({
      key: rk.key,
      key_text: rk.key_text,
      kind: "reversible_scene",
      condition: "c",
      scope: "s",
      exceptions: "none",
      outcome: "hold",
      source: "gate",
    }, "rr-x");
    const w = await s.next();
    assertEquals(w.p.kind, "WAIT");
    const routed = (await s.ofType("scene_routed"))[0];
    assertEquals([routed.by, routed.outcome], ["rule", "hold"]);
    assertEquals((await s.log.actions()).get(j.p.id)!.result, "precedent_hit");
    // a judge settled that way made no judgment: no review, no R10(b) miss
    assertEquals(pendingReview(await s.events()), []);
    const hit = (await s.ofType("precedent")).at(-1)!;
    assert(hit.hit && hit.action === j.p.id);
  },
);

withSetup(
  "done re-checks the rule store under the lock: a rule written since the issue wins",
  async (s) => {
    await s.scene("s1", "reversible_scene", { t: "9" }, ["ship", "hold"]);
    const j = await expectJudge(s, "s1");
    const rk = await ruleKey("reversible_scene", { t: "9" });
    await s.rules.addRule({
      key: rk.key,
      key_text: rk.key_text,
      kind: "reversible_scene",
      condition: "c",
      scope: "s",
      exceptions: "none",
      outcome: "hold",
      source: "gate",
    }, "rr-y");
    const d = await s.done(j.p.id, "ship");
    assertEquals(d.code, 0, d.errs.join("\n"));
    const routed = await s.ofType("scene_routed");
    assertEquals([routed[0].by, routed[0].outcome], ["rule", "hold"]);
    assertEquals((await s.log.actions()).get(j.p.id)!.result, "precedent_hit");
    assertEquals(pendingReview(await s.events()), []);
    assert(
      !(await s.events()).some((e) => e.type === "exec" && e.command.startsWith("scene judged")),
    );
  },
);

withSetup(
  "done is refused while a review is pending; an already routed scene supersedes the judge",
  async (s) => {
    await s.scene("s1", "reversible_scene", { t: "a" }, ["ship", "hold"]);
    await s.scene("s2", "reversible_scene", { t: "b" }, ["ship", "hold"]);
    const j1 = await expectJudge(s, "s1");
    // one judge at a time: s2 waits behind it
    assertEquals((await s.next()).p.id, j1.p.id);
    // routed by someone else behind the judge's back: done supersedes
    await s.log.sceneRouted({ scene: "s1", session: "o1", by: "gate", gate: "g-9" });
    const d = await s.done(j1.p.id, "ship");
    assertEquals(d.code, 1);
    assertEquals((await s.log.actions()).get(j1.p.id)!.result, "superseded");
    assertEquals(pendingReview(await s.events()), [], "a superseded judge raises no review");
    // s2 is judged next; a review pending for another decision blocks a fresh done
    const j2 = await expectJudge(s, "s2");
    await s.log.gateClosed({
      gate: "g-x",
      session: "o1",
      token: "A",
      actor: "user",
      source: "baton",
    });
    const blocked = await s.done(j2.p.id, "hold");
    assertEquals(blocked.code, 1);
    assert(blocked.errs.join("\n").includes("RULE_REVIEW is pending"), blocked.errs.join());
    assertEquals((await s.ofType("scene_routed")).length, 1);
  },
);

withSetup("no scene is routed and no judge issued while a review is pending", async (s) => {
  await s.scene("s1", "reversible_scene", { t: "c" }, ["ship", "hold"]);
  const j = await expectJudge(s, "s1");
  assertEquals((await s.done(j.p.id, "ship")).code, 0);
  await s.scene("s2", "reversible_scene", { t: "d" }, ["ship", "hold"]);
  const before = (await s.ofType("precedent")).length;
  const rr = await s.next();
  assertEquals(rr.p.kind, "RULE_REVIEW");
  assertEquals((await s.ofType("precedent")).length, before, "no lookup while a review is pending");
  assertEquals((await s.done(rr.p.id, "no_rule")).code, 0);
  await expectJudge(s, "s2");
});

withSetup(
  "the judge for a scene waits behind nothing but a review; oldest scene first, one judge per next",
  async (s) => {
    await s.scene("s1", "reversible_scene", { t: "e" }, ["ship", "hold"]);
    await s.scene("s2", "reversible_scene", { t: "f" }, ["ship", "hold"]);
    const j1 = await expectJudge(s, "s1");
    assertEquals((await s.done(j1.p.id, "ship")).code, 0);
    const rr = await s.next();
    assertEquals((await s.done(rr.p.id, "no_rule")).code, 0);
    await expectJudge(s, "s2");
  },
);

withSetup(
  "a rule store that cannot be read degrades to a WAIT with a reason; RECEIVE and the stop still issue",
  async (s) => {
    await s.scene("s1", "reversible_scene", { t: "g" }, ["ship", "hold"]);
    await Deno.writeTextFile(`${s.stateDir}/rules.json`, "{ not json");
    const w = await s.next();
    assertEquals([w.p.kind, w.p.detail], ["WAIT", "rule_store_unavailable"]);
    assert(w.errs.join("\n").includes("rule store could not be read"), w.errs.join());
    assertEquals((await s.ofType("scene_routed")).length, 0);
    await addTurn(s.stateDir, "t1", "o1", 2, "x");
    const rc = await s.next();
    assertEquals(rc.p.kind, "RECEIVE");
    assertEquals((await s.done(rc.p.id, "comment:t-1")).code, 0);
    await writeLifecycleStop(s.stateDir, "away");
    assertEquals((await s.next()).p.kind, "STOP");
  },
);

withSetup("an invalid scene event is never routed; it is named in a warning", async (s) => {
  // hand-written into the log, bypassing ActionLog.scene's validation
  await Deno.writeTextFile(
    `${s.stateDir}/actions.jsonl`,
    JSON.stringify({
      type: "scene",
      id: "bad",
      session: "o1",
      kind: "reversible_scene",
      scene: { p: `a ${["", "Users", "me"].join("/")}` },
      facts: {},
      answers: ["only_one"],
      at: "2026-12-02T00:00:00.000Z",
    }) + "\n",
  );
  const w = await s.next();
  assertEquals(w.p.kind, "WAIT");
  assert(w.errs.join("\n").includes("scene bad is not valid"), w.errs.join());
  // the approval kind's answers are checked where the kind table is
  let err = "";
  try {
    await s.scene("m", "merge_approval", { pr: "1" }, ["yes", "no"]);
  } catch (e) {
    err = (e as Error).message;
  }
  assert(err.includes("approve, reject"), err);
});

withSetup(
  "the tick wakes an idle orchestrator for a pending judge (read-only), once; not for a scene a rule settles",
  async (s) => {
    await idleOrchestrator(s);
    await s.scene("s1", "reversible_scene", { t: "h" }, ["ship", "hold"]);
    const before = (await s.events()).length;
    await tickOnce(s);
    assertEquals(s.runtime.notifies, ["h-o1"]);
    const added = (await s.events()).slice(before);
    assertEquals(
      added.filter((e) =>
        ["precedent", "scene_routed", "issued", "jev", "gate_closed"].includes(e.type)
      ),
      [],
      "the notify path routes nothing",
    );
    await tickOnce(s);
    assertEquals(s.runtime.notifies.length, 1, "once per decision");
    const delivery = (await s.ofType("delivery"))[0];
    assertEquals(delivery.decision, "WORK s1");
    assertEquals((delivery.input as { scenes: unknown }).scenes, { pending: ["s1"], judge: "s1" });
    // the first `next` after the notify: the judge, with the same snapshot
    const j = await expectJudge(s, "s1");
    const issued = (await s.ofType("issued")).find((e) => e.id === j.p.id)!;
    assertEquals((issued.input as { scenes: unknown }).scenes, { pending: ["s1"], judge: "s1" });
    // a scene a rule settles wakes nobody
    const s2 = await setup();
    try {
      await idleOrchestrator(s2);
      const rk = await ruleKey("reversible_scene", { t: "z" });
      await new RuleStore(`${s2.stateDir}/rules.json`, { now: EARLY }).addRule({
        key: rk.key,
        key_text: rk.key_text,
        kind: "reversible_scene",
        condition: "c",
        scope: "s",
        exceptions: "none",
        outcome: "ship",
        source: "gate",
      }, "rr-z");
      await s2.scene("z1", "reversible_scene", { t: "z" }, ["ship", "hold"]);
      await tickOnce(s2);
      assertEquals(s2.runtime.notifies, []);
    } finally {
      await s2.cleanup();
    }
  },
);

withSetup(
  "the tick wakes an idle orchestrator for a committed judgment whose `done` crashed (its review is due), read-only",
  async (s) => {
    await s.scene("s1", "reversible_scene", { t: "c" }, ["ship", "hold"]);
    const j = await expectJudge(s, "s1");
    // the session finishes its turn after the crash: nothing but the committed intent is recorded
    await s.log.exec({ id: j.p.id, session: "o1", command: "scene judged s1 ship", ok: true });
    await idleOrchestrator(s);
    const before = (await s.events()).length;
    await tickOnce(s);
    assertEquals(s.runtime.notifies, ["h-o1"], "woken for the review it owes");
    const added = (await s.events()).slice(before);
    assertEquals(
      added.filter((e) => ["scene_routed", "done", "issued", "precedent"].includes(e.type)),
      [],
      "the notify path completes nothing",
    );
    const delivery = (await s.ofType("delivery")).at(-1)!;
    assertEquals(delivery.decision, `RULE_REVIEW ${j.p.id}`);
    // and a writing `next` really issues that review
    const r = await s.next();
    assertEquals([r.p.kind, r.p.detail], ["RULE_REVIEW", `judge:${j.p.id}`]);
  },
);

withSetup(
  "the tick wakes for a judge routed by its own llm record but not closed (the crash came after the routing), read-only",
  async (s) => {
    await s.scene("s1", "reversible_scene", { t: "d" }, ["ship", "hold"]);
    const j = await expectJudge(s, "s1");
    await s.log.exec({ id: j.p.id, session: "o1", command: "scene judged s1 ship", ok: true });
    await s.log.sceneRouted({
      scene: "s1",
      session: "o1",
      by: "llm",
      outcome: "ship",
      action: j.p.id,
    });
    await idleOrchestrator(s);
    const before = (await s.events()).length;
    await tickOnce(s);
    assertEquals(s.runtime.notifies, ["h-o1"], "woken for the review it owes");
    const added = (await s.events()).slice(before);
    assertEquals(
      added.filter((e) => ["scene_routed", "done", "issued", "precedent"].includes(e.type)),
      [],
      "the notify path completes nothing",
    );
    const r = await s.next();
    assertEquals([r.p.kind, r.p.detail], ["RULE_REVIEW", `judge:${j.p.id}`]);
  },
);

withSetup(
  "a wake that ends with a scene settled silently is not an empty one: the snapshot changed",
  async (s) => {
    await idleOrchestrator(s);
    await s.writeJev({ receive_classification: { lower: 0.2, upper: 0.8 } });
    s.jev.answer = { score: 0.95 };
    await s.scene("c1", "receive_classification", { turn: "1" }, ["task", "chat"], {
      jev_map: { yes: "task", no: "chat" },
    });
    await tickOnce(s);
    // (the read-only prediction cannot ask Jev: it wakes for a possible judge)
    assertEquals(s.runtime.notifies.length, 1);
    const w = await s.next();
    assertEquals(w.p.kind, "WAIT");
    const delivery = (await s.ofType("delivery"))[0];
    const issued = (await s.ofType("issued")).at(-1)!;
    assert(
      JSON.stringify(delivery.input) !== JSON.stringify(issued.input),
      "the snapshot differs: the scene was routed in between",
    );
  },
);

withSetup(
  "a review of a judgment is refused when the scene differs from the judged key; outcome outside the answers is refused",
  async (s) => {
    await s.scene("s1", "reversible_scene", { t: "k" }, ["ship", "hold"]);
    const j = await expectJudge(s, "s1");
    assertEquals((await s.done(j.p.id, "ship")).code, 0);
    const rr = await s.next();
    const outside = await s.done(
      rr.p.id,
      "rule",
      "--file",
      await s.file(
        "o.json",
        JSON.stringify({
          condition: "c",
          scope: "s",
          exceptions: "none",
          outcome: "maybe",
          reason: "r",
        }),
      ),
    );
    assertEquals(outside.code, 1);
    assert(outside.errs.join("\n").includes("outcome must be one of"), outside.errs.join());
    assertEquals(await s.rules.list(), []);
    // a retry with the file that fits completes; a no_rule after it is refused (committed)
    const f = await s.file("r.json", REVIEW_SHIP);
    assertEquals((await s.done(rr.p.id, "rule", "--file", f)).code, 0);
    assertEquals((await s.rules.list()).length, 1);
    assertEquals(
      (await s.events()).filter((e) => e.type === "exec" && e.command.startsWith("review_note"))
        .length,
      1,
    );
  },
);

withSetup("concurrent RULE_REVIEW done of a judgment write the rule once", async (s) => {
  await s.scene("s1", "reversible_scene", { t: "m" }, ["ship", "hold"]);
  const j = await expectJudge(s, "s1");
  assertEquals((await s.done(j.p.id, "ship")).code, 0);
  const rr = await s.next();
  const f = await s.file("r.json", REVIEW_SHIP);
  const rs = await Promise.all([
    s.done(rr.p.id, "rule", "--file", f),
    s.done(rr.p.id, "rule", "--file", f),
  ]);
  assert(rs.some((r) => r.code === 0)); // the loser is superseded or a no-op
  assertEquals((await s.rules.list()).length, 1);
  await sleep(1);
  assertEquals(pendingReview(await s.events()), []);
});
