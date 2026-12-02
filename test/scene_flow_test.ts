// Stage B2: the ladder driver and the LLM judgment, end to end through the CLI with a fake task
// store and fake gates: scene -> rule miss -> (Jev) -> WORK judge -> done -> RULE_REVIEW -> rule ->
// the same scene again is a rule hit; approval and irreversible scenes go to the gate and never
// reach Jev or the judge; an answer outside the closed set goes to the gate.

import { assert, assertEquals } from "./deps.ts";
import { judgmentHasRule } from "../src/report/facts.ts";
import { r10NoJudgment } from "../src/report/metrics.ts";
import { pendingReview } from "../src/core/review.ts";
import { foldScenes } from "../src/request/scene.ts";
import { ruleKey } from "../src/rules/key.ts";
import { addTurn } from "./gate_flow_support.ts";
import { expectJudge, gateFile, REVIEW_SHIP, S, setup } from "./scene_support.ts";

const withSetup = (name: string, fn: (s: S) => Promise<void>) =>
  Deno.test(name, async () => {
    const s = await setup();
    try {
      await fn(s);
    } finally {
      await s.cleanup();
    }
  });

withSetup(
  "scene -> rule miss -> WORK judge -> done answer -> RULE_REVIEW -> rule (llm_judgment) -> the same scene is a rule hit",
  async (s) => {
    assert(await s.scene("s1", "reversible_scene", { topic: "x" }, ["ship", "hold"]));
    const j = await expectJudge(s, "s1");
    // printed: the facts and the closed set; accepted: the answers and none_of_these
    const text = j.lines.join("\n");
    assert(text.includes("facts of s1") && text.includes("Closed answer set: ship | hold"), text);
    assertEquals(j.p.accepts, ["ship", "hold", "none_of_these"]);
    const rk = await ruleKey("reversible_scene", { topic: "x" });
    const issued = (await s.ofType("issued")).find((e) => e.id === j.p.id)!;
    assertEquals(issued.refs, [`key:${rk.key}`]);
    assertEquals([issued.kind, issued.task, issued.detail], ["WORK", "s1", "judge"]);
    // the lookup is logged, a miss, and names the action
    const prec = await s.ofType("precedent");
    assertEquals(prec.length, 1);
    assert(!prec[0].hit && prec[0].action === j.p.id && prec[0].kind === "reversible_scene");
    // open: re-printed (the same action), with a fresh logged lookup
    assertEquals((await s.next()).p.id, j.p.id);
    assertEquals((await s.ofType("precedent")).length, 2);

    const d = await s.done(j.p.id, "ship");
    assertEquals(d.code, 0, d.errs.join("\n"));
    const routed = await s.ofType("scene_routed");
    assertEquals(routed.length, 1);
    assertEquals([routed[0].scene, routed[0].by, routed[0].outcome], ["s1", "llm", "ship"]);
    assertEquals(pendingReview(await s.events()).map((p) => p.ref), [`judge:${j.p.id}`]);
    // intent first: the judged exec precedes the routing record
    const evs = await s.events();
    const iExec = evs.findIndex((e) => e.type === "exec" && e.command === "scene judged s1 ship");
    const iRouted = evs.findIndex((e) => e.type === "scene_routed");
    assert(iExec >= 0 && iExec < iRouted);

    // the review is next; it names the judgment, not a gate task
    const rr = await s.next();
    assertEquals([rr.p.kind, rr.p.detail, rr.p.task], ["RULE_REVIEW", `judge:${j.p.id}`, null]);
    assert(rr.lines.join("\n").includes("Your judgment of scene s1"));
    const rd = await s.done(rr.p.id, "rule", "--file", await s.file("r.json", REVIEW_SHIP));
    assertEquals(rd.code, 0, rd.errs.join("\n"));
    const rules = await s.rules.list();
    assertEquals(rules.length, 1);
    assertEquals([rules[0].source, rules[0].kind, rules[0].key, rules[0].outcome], [
      "llm_judgment",
      "reversible_scene",
      rk.key,
      "ship",
    ]);
    assertEquals(rules[0].created_by, rr.p.id);
    assertEquals(pendingReview(await s.events()), []);
    // the review text is kept in L1 (there is no task to post it on)
    assert(
      (await s.events()).some((e) => e.type === "exec" && e.command === `review_note ${rr.p.id}`),
    );

    // the same scene again: a rule hit, no judge, no review
    await s.scene("s2", "reversible_scene", { topic: "x" }, ["ship", "hold"]);
    const after = await s.next();
    assertEquals(after.p.kind, "WAIT");
    const r2 = (await s.ofType("scene_routed")).find((e) => e.scene === "s2")!;
    assertEquals([r2.by, r2.outcome, r2.rule], ["rule", "ship", rules[0].id]);
    const issuedWork = (await s.ofType("issued")).filter((e) => e.kind === "WORK");
    assertEquals(issuedWork.length, 1, "no second judge");
    assertEquals(pendingReview(await s.events()), []);
    const hit = (await s.ofType("precedent")).at(-1)!;
    assert(hit.hit && hit.rule === rules[0].id);

    // R10(b): the judgment had no rule at its issue time and was followed by its review
    const all = await s.events();
    const r10 = r10NoJudgment([], all, { hasRule: judgmentHasRule(all, await s.rules.list()) });
    assertEquals([r10.judgments, r10.judgmentsWithRule, r10.judgmentsWithoutRuleReview], [1, 0, 0]);
    assert(!r10.reasons.some((r) => r.includes("rule existence unknown")), r10.reasons.join(";"));
    // a rule store that was not read makes the row unknown for it, never a pass
    const unread = r10NoJudgment([], all, { hasRule: judgmentHasRule(all, undefined) });
    assert(unread.reasons.some((r) => r.includes("rule existence unknown")));
  },
);

withSetup(
  "an approval scene is asked, never judged and never given to Jev (also with Jev on and thresholds)",
  async (s) => {
    await s.writeJev({ merge_approval: { lower: 0.2, upper: 0.8 } });
    s.jev.answer = { score: 0.99 };
    await s.scene("m1", "merge_approval", { pr: "7" }, ["approve", "reject"], {
      jev_map: { yes: "approve", no: "reject" },
    });
    const ask = await s.next();
    assertEquals([ask.p.kind, ask.p.detail], ["ASK", "scene:m1"]);
    assertEquals(s.jev.calls.length, 0, "Jev is never asked about an approval");
    assertEquals((await s.ofType("jev")).length, 0);
    assert((await s.ofType("issued")).every((e) => !(e.kind === "WORK")));
    // the gate: an approval gate with the scene's key; the options are approve / reject
    const f = await s.file("a.json", gateFile(["approve", "reject"], "approve"));
    const d = await s.done(ask.p.id, "filled", "--file", f);
    assertEquals(d.code, 0, d.errs.join("\n"));
    const g = s.gates.recs.get("g-1")!;
    assertEquals([g.template.kind, g.template.approval, g.template.options], [
      "merge_approval",
      true,
      ["approve", "reject"],
    ]);
    // the scene is routed to the gate
    const routed = (await s.ofType("scene_routed"))[0];
    assertEquals([routed.by, routed.gate, routed.action], ["gate", "g-1", ask.p.id]);
    assertEquals((await s.next()).p.detail, "gate:g-1");
    // the user answers; the review is a gate review; its rule outcome must be an answer
    await addTurn(s.stateDir, "t1", "o1", 5, "ans");
    const rc = await s.next();
    const a = await s.done(rc.p.id, "answer:g-1", "--answer", "approve");
    assertEquals(a.code, 0, a.errs.join("\n"));
    const rr = await s.next();
    assertEquals([rr.p.kind, rr.p.detail], ["RULE_REVIEW", "gate:g-1"]);
    const bad = await s.done(
      rr.p.id,
      "rule",
      "--file",
      await s.file("bad.json", REVIEW_SHIP),
    );
    assertEquals(bad.code, 1);
    assert(
      bad.errs.join("\n").includes("outcome must be one of the scene's answers"),
      bad.errs.join(),
    );
    assertEquals(await s.rules.list(), [], "nothing was written");
    assertEquals(s.gates.reviews("g-1").length, 0, "nothing was posted");
    const ok = await s.done(
      rr.p.id,
      "rule",
      "--file",
      await s.file(
        "ok.json",
        JSON.stringify({
          condition: "the same PR",
          scope: "merges",
          exceptions: "none",
          outcome: "approve",
          reason: "the user approved",
        }),
      ),
    );
    assertEquals(ok.code, 0, ok.errs.join("\n"));
    assertEquals((await s.rules.list())[0].source, "gate");
    // the same approval scene again: a rule hit, no gate
    await s.scene("m2", "merge_approval", { pr: "7" }, ["approve", "reject"]);
    assertEquals((await s.next()).p.kind, "WAIT");
    const r2 = (await s.ofType("scene_routed")).find((e) => e.scene === "m2")!;
    assertEquals([r2.by, r2.outcome], ["rule", "approve"]);
    assertEquals(s.gates.creates, 1);
    assertEquals(s.jev.calls.length, 0);
  },
);

withSetup(
  "an irreversible scene and an unknown kind go to the gate with letter options; Jev and the judge are never reached",
  async (s) => {
    await s.writeJev({
      irreversible_op: { lower: 0.2, upper: 0.8 },
      brand_new_kind: { lower: 0.2, upper: 0.8 },
    });
    s.jev.answer = { score: 0.99 };
    await s.scene("i1", "irreversible_op", { op: "wipe" }, ["proceed", "abort", "defer"]);
    const ask = await s.next();
    assertEquals([ask.p.kind, ask.p.detail], ["ASK", "scene:i1"]);
    assert(
      ask.lines.join("\n").includes("A = proceed, B = abort, C = defer"),
      ask.lines.join("\n"),
    );
    const d = await s.done(
      ask.p.id,
      "filled",
      "--file",
      await s.file("i.json", gateFile(["A", "B", "C"], "B")),
    );
    assertEquals(d.code, 0, d.errs.join("\n"));
    assertEquals(s.gates.recs.get("g-1")!.template.options, ["A", "B", "C"]);
    // an unknown kind is Irreversible: a gate, the port untouched
    await s.scene("u1", "brand_new_kind", { x: 1 }, ["yes_do", "no_dont"], {
      jev_map: { yes: "yes_do", no: "no_dont" },
    });
    const ask2 = await s.next();
    assertEquals([ask2.p.kind, ask2.p.detail], ["ASK", "scene:u1"]);
    assertEquals(s.jev.calls.length, 0);
    assertEquals((await s.ofType("jev")).length, 0);
    assert((await s.ofType("issued")).every((e) => e.kind !== "WORK"));
  },
);

withSetup(
  "LowRisk with Jev on: yes / no decide (answer logged, no judge, no review); pass -> judge; no map or unavailable -> judge",
  async (s) => {
    await s.writeJev({ receive_classification: { lower: 0.2, upper: 0.8 } });
    const lowRisk = (id: string, extra = {}) =>
      s.scene(id, "receive_classification", { turn: id }, ["task", "chat"], extra);
    const map = { jev_map: { yes: "task", no: "chat" } };
    // yes
    s.jev.answer = { score: 0.9 };
    await lowRisk("c1", map);
    const w1 = await s.next();
    assertEquals(w1.p.kind, "WAIT");
    let routed = (await s.ofType("scene_routed")).find((e) => e.scene === "c1")!;
    assertEquals([routed.by, routed.outcome], ["jev", "task"]);
    // no
    s.jev.answer = { score: 0.1 };
    await lowRisk("c2", map);
    assertEquals((await s.next()).p.kind, "WAIT");
    routed = (await s.ofType("scene_routed")).find((e) => e.scene === "c2")!;
    assertEquals([routed.by, routed.outcome], ["jev", "chat"]);
    const jev = await s.ofType("jev");
    assertEquals(jev.map((e) => e.verdict), ["yes", "no"]);
    assert(jev.every((e) => e.kind === "receive_classification" && e.thresholds));
    // a Jev decision is not reviewed and no WORK was issued
    assertEquals(pendingReview(await s.events()), []);
    assert((await s.ofType("issued")).every((e) => e.kind !== "WORK"));
    // pass (between the thresholds) -> the LLM step
    s.jev.answer = { score: 0.5 };
    await lowRisk("c3", map);
    await expectJudge(s, "c3");
    assertEquals((await s.ofType("jev")).at(-1)!.verdict, "pass");
    assertEquals(s.jev.calls.length, 3);
    // answer it so the next scenes are routed
    const open = (await s.ofType("issued")).find((e) => e.kind === "WORK")!;
    assertEquals((await s.done(open.id, "task")).code, 0);
    const rr = await s.next();
    assertEquals(rr.p.kind, "RULE_REVIEW");
    assertEquals((await s.done(rr.p.id, "no_rule")).code, 0);
    // a scene without a jev_map: Jev is not asked
    const before = s.jev.calls.length;
    await lowRisk("c4");
    await expectJudge(s, "c4");
    assertEquals(s.jev.calls.length, before);
  },
);

withSetup("Jev off, unconfigured or unavailable: a LowRisk scene goes to the judge", async (s) => {
  const map = { jev_map: { yes: "task", no: "chat" } };
  await s.scene("c1", "receive_classification", { turn: "1" }, ["task", "chat"], map);
  // no jev.json: off, the port is not called
  const j = await expectJudge(s, "c1");
  assertEquals(s.jev.calls.length, 0);
  assertEquals((await s.done(j.p.id, "chat")).code, 0);
  const rr = await s.next();
  assertEquals((await s.done(rr.p.id, "no_rule")).code, 0);
  // configured, but the port answers unavailable: the event says so, the judge follows
  await s.writeJev({ receive_classification: { lower: 0.2, upper: 0.8 } });
  s.jev.answer = { unavailable: "down" };
  await s.scene("c2", "receive_classification", { turn: "2" }, ["task", "chat"], map);
  await expectJudge(s, "c2");
  assertEquals((await s.ofType("jev")).at(-1)!.verdict, "unavailable");
});

withSetup(
  "an answer outside the closed set (none_of_these) routes the scene to the gate with the scene's options; no review for the judge",
  async (s) => {
    await s.scene("s1", "reversible_scene", { topic: "y" }, ["ship", "hold"]);
    const j = await expectJudge(s, "s1");
    // free text is not an accepted result: refused, the action stays open
    const free = await s.done(j.p.id, "maybe later");
    assertEquals(free.code, 1);
    assert(free.errs.join("\n").includes("not accepted"), free.errs.join());
    assertEquals((await s.log.openAction("o1"))?.id, j.p.id);
    const d = await s.done(j.p.id, "none_of_these");
    assertEquals(d.code, 0, d.errs.join("\n"));
    // no judgment: no routing record, no review
    assertEquals((await s.ofType("scene_routed")).length, 0);
    assertEquals(pendingReview(await s.events()), []);
    const ask = await s.next();
    assertEquals([ask.p.kind, ask.p.detail], ["ASK", "scene:s1"]);
    // the precedent lookup runs again before the gate
    const prec = await s.ofType("precedent");
    assertEquals(prec.at(-1)!.action, ask.p.id);
    assert(!prec.at(-1)!.hit);
    assert(ask.lines.join("\n").includes("A = ship, B = hold"), ask.lines.join("\n"));
    const f = await s.done(
      ask.p.id,
      "filled",
      "--file",
      await s.file("g.json", gateFile(["A", "B"], "A")),
    );
    assertEquals(f.code, 0, f.errs.join("\n"));
    assertEquals(s.gates.recs.get("g-1")!.template.options, ["A", "B"]);
    // R10(b): a judge closed without an answer is not a judgment that lacks its review
    const all = await s.events();
    const r10 = r10NoJudgment([], all, { hasRule: judgmentHasRule(all, []) });
    assertEquals([r10.judgments, r10.judgmentsWithoutRuleReview], [0, 0]);
    // the fold: routed by the gate
    const st = foldScenes(all).states[0];
    assertEquals([st.phase, st.routed?.by, st.toGate], ["routed", "gate", true]);
  },
);
