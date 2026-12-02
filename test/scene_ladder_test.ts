// Stage B2, unit level: the scene event and its fold, the ladder driver (routeScene / judgeStep /
// peekScene) against the routing model, the review rule for judge results and the R10(b) table.

import { assert, assertEquals, assertRejects } from "./deps.ts";
import { JEV_OFF, type JevConfig, type JevPort } from "../src/classify/jev.ts";
import { JUDGE_NO_ANSWER, pendingReview } from "../src/core/review.ts";
import { ActionLog, type IssuedEvent, type LogEvent, sceneProblems } from "../src/log/actions.ts";
import { judgmentHasRule } from "../src/report/facts.ts";
import { r10NoJudgment } from "../src/report/metrics.ts";
import { foldScenes, recordScene } from "../src/request/scene.ts";
import { ruleKey } from "../src/rules/key.ts";
import { KIND_TABLE, kindOf } from "../src/rules/kinds.ts";
import { judgeStep, LadderBug, peekScene, routeScene } from "../src/rules/ladder.ts";
import type { Rule } from "../src/rules/store.ts";
import { FakeJev } from "./scene_support.ts";
import { tempDir } from "./scratch_db.ts";

const T0 = Date.UTC(2026, 11, 2, 10, 0, 0);
let tick = 0;
const clock = () => new Date(T0 + 1000 * tick++);

async function withLog(fn: (log: ActionLog, dir: string) => Promise<void>) {
  const dir = await tempDir();
  try {
    await fn(new ActionLog(`${dir}/actions.jsonl`, clock), dir);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

const base = (over: Record<string, unknown> = {}) =>
  ({
    id: "s1",
    session: "o1",
    kind: "reversible_scene",
    scene: { a: 1 },
    facts: { f: "short" },
    answers: ["yes_do", "no_dont"],
    ...over,
  }) as Parameters<ActionLog["scene"]>[0];

Deno.test("ActionLog.scene is idempotent per id and refuses bad scenes", async () => {
  await withLog(async (log) => {
    assertEquals(await log.scene(base()), true);
    assertEquals(await log.scene(base({ facts: { f: "other" } })), false);
    assertEquals((await log.events()).filter((e) => e.type === "scene").length, 1);
    const bad = async (over: Record<string, unknown>, why: string) => {
      const e = await assertRejects(() => log.scene(base({ id: "x", ...over })), Error);
      assert(e.message.includes(why), `${e.message} lacks ${why}`);
    };
    await bad({ answers: ["only"] }, "2 to 8");
    await bad({ answers: ["a", "a"] }, "unique");
    await bad({ answers: ["none_of_these", "b"] }, "reserved");
    await bad({ answers: ["superseded", "b"] }, "reserved");
    await bad({ answers: ["precedent_hit", "b"] }, "reserved");
    await bad({ answers: ["with space", "b"] }, "bad answer token");
    await bad({ answers: ["a:<x>", "b"] }, "bad answer token");
    await bad({ answers: Array.from({ length: 9 }, (_, i) => `a${i}`) }, "2 to 8");
    await bad({ jev_map: { yes: "yes_do", no: "other" } }, "jev_map");
    await bad({ jev_map: { yes: "yes_do", no: "yes_do" } }, "jev_map");
    await bad({ kind: "Bad Kind" }, "kind must be");
    await bad({ id: "has space" }, "id must be");
    await bad({ facts: { f: "x".repeat(301) } }, "longer than 300");
    await bad({ facts: { f: `see ${["", "Users", "me", "x"].join("/")}` } }, "local path");
    await bad({ scene: { a: "token sk-aaaaaaaaaaaaaaaaaaaaaaaa" } }, "API key");
    await bad({ scene: { a: { nested: 1 } as unknown as string } }, "must be a string");
  });
});

Deno.test("recordScene: an approval kind is answered approve / reject; a too long key is refused", async () => {
  await withLog(async (log) => {
    await assertRejects(
      () => recordScene(log, base({ kind: "merge_approval", answers: ["ok", "no"] })),
      Error,
      "approve, reject",
    );
    assert(
      await recordScene(log, base({ kind: "merge_approval", answers: ["approve", "reject"] })),
    );
    const fields = Object.fromEntries(
      Array.from({ length: 12 }, (_, i) => [`f${i}`, "x".repeat(150)]),
    );
    await assertRejects(
      () => recordScene(log, base({ id: "long", scene: fields })),
      Error,
      "key longer than 1000",
    );
  });
});

Deno.test("the fold: unrouted until a routing record, a done judge with an answer or a done ASK; none_of_these goes to the gate", async () => {
  await withLog(async (log) => {
    for (const id of ["a", "b", "c", "d", "e", "f"]) await log.scene(base({ id }));
    const judge = async (scene: string, id: string, result?: string) => {
      await log.issue({
        id,
        role: "orchestrator",
        session: "o1",
        task: scene,
        kind: "WORK",
        detail: "judge",
        commands: [],
        accepts: [],
        input: null,
      });
      if (result) await log.done(id, result);
    };
    await judge("b", "j-b"); // open judge
    await judge("c", "j-c", "none_of_these"); // past the LLM step, not routed
    await judge("d", "j-d", "yes_do"); // answered: routed (derived)
    await judge("e", "j-e", "superseded"); // stale: unrouted
    await log.sceneRouted({ scene: "f", session: "o1", by: "jev", outcome: "yes_do" });
    const f = foldScenes(await log.events());
    const by = Object.fromEntries(f.states.map((s) => [s.scene.id, s]));
    assertEquals(
      ["a", "b", "c", "d", "e", "f"].map((i) => by[i].phase),
      ["unrouted", "judging", "gate_bound", "routed", "unrouted", "routed"],
    );
    assertEquals([by.c.toGate, by.d.routed?.by, by.d.routed?.outcome], [true, "llm", "yes_do"]);
    assertEquals(by.b.openJudge?.id, "j-b");
    // a routing record is idempotent: the first stands
    assertEquals(await log.sceneRouted({ scene: "f", session: "o1", by: "rule" }), false);
    // an ASK done `filled` routes to the gate, `precedent_hit` to a rule
    for (const [scene, id, res] of [["a", "k-a", "filled"], ["e", "k-e", "precedent_hit"]]) {
      await log.issue({
        id,
        role: "orchestrator",
        session: "o1",
        kind: "ASK",
        detail: `scene:${scene}`,
        commands: [],
        accepts: [],
        input: null,
      });
      await log.done(id, res);
    }
    const g = foldScenes(await log.events()).states;
    assertEquals(g.find((s) => s.scene.id === "a")!.routed?.by, "gate");
    assertEquals(g.find((s) => s.scene.id === "e")!.routed?.by, "rule");
  });
});

// ---- the ladder driver against the routing model --------------------------------------------

const mkRules = (rules: Partial<Rule>[] = []) => ({
  lookup: (key: string) =>
    Promise.resolve(rules.find((r) => r.key === key && r.status !== "superseded") as Rule),
});

function deps(log: ActionLog, jev: FakeJev, config: JevConfig, rules = mkRules(), review = false) {
  return {
    log,
    rules,
    session: "o1",
    jev: { config, port: jev as JevPort },
    reviewPending: review,
  };
}

const everyKindConfig: JevConfig = {
  on: true,
  kinds: Object.fromEntries(
    [...Object.keys(KIND_TABLE), "unheard_of"].map((k) => [k, { lower: 0.2, upper: 0.8 }]),
  ),
};

Deno.test("every kind: Approval, Irreversible and unknown kinds never reach Jev or the judge; LowRisk reaches Jev; Reversible only the judge", async () => {
  await withLog(async (log) => {
    for (const kind of [...Object.keys(KIND_TABLE), "unheard_of"]) {
      const jev = new FakeJev();
      jev.answer = { score: 0.99 };
      const answers = kindOf(kind) === "Approval" ? ["approve", "reject"] : ["yes_do", "no_dont"];
      const scene = {
        type: "scene" as const,
        id: "s",
        session: "o1",
        kind,
        scene: { k: kind },
        facts: { f: "x" },
        answers,
        jev_map: { yes: answers[0], no: answers[1] },
        at: new Date(T0).toISOString(),
      };
      const r = await routeScene(deps(log, jev, everyKindConfig), scene, { action: "a-1" });
      const k = kindOf(kind);
      if (k === "LowRisk") {
        assert("by" in r && r.by === "jev" && r.outcome === answers[0], kind);
        assertEquals(jev.calls.length, 1, kind);
      } else {
        assertEquals(jev.calls.length, 0, `${kind} must not reach Jev`);
        assertEquals("next" in r && r.next, k === "Reversible" ? "judge" : "gate", kind);
      }
      // and the judge step is refused by the model for the gate-only kinds
      if (k === "Approval" || k === "Irreversible") {
        assertThrowsBug(() => judgeStep(scene, true));
        assertThrowsBug(() => judgeStep(scene, false));
      } else {
        assertEquals(judgeStep(scene, true), "routed");
        assertEquals(judgeStep(scene, false), "gate");
      }
    }
  });
});

function assertThrowsBug(f: () => unknown) {
  try {
    f();
  } catch (e) {
    assert(e instanceof LadderBug, `not a LadderBug: ${e}`);
    return;
  }
  throw new Error("expected a LadderBug");
}

Deno.test("routeScene: a pending review is a caller error (the model refuses `scene`); a miss logs the lookup", async () => {
  await withLog(async (log) => {
    const scene = {
      type: "scene" as const,
      id: "s",
      session: "o1",
      kind: "reversible_scene",
      scene: { a: 1 },
      facts: {},
      answers: ["x1", "x2"],
      at: new Date(T0).toISOString(),
    };
    await assertRejects(
      () => routeScene(deps(log, new FakeJev(), JEV_OFF, mkRules(), true), scene, { action: null }),
      Error,
      "RULE_REVIEW is pending",
    );
    assertEquals((await log.events()).length, 0, "nothing logged");
    const r = await routeScene(deps(log, new FakeJev(), JEV_OFF), scene, { action: "a-9" });
    assertEquals("next" in r && r.next, "judge");
    const prec = (await log.events()).filter((e) => e.type === "precedent");
    assertEquals(prec.length, 1);
    assert(prec[0].type === "precedent" && !prec[0].hit && prec[0].action === "a-9");
  });
});

Deno.test("routeScene: a rule hit decides (logged hit); an outcome outside the closed set fails closed to the gate; resume skips Jev", async () => {
  await withLog(async (log) => {
    const scene = {
      type: "scene" as const,
      id: "s",
      session: "o1",
      kind: "receive_classification",
      scene: { a: 1 },
      facts: {},
      answers: ["x1", "x2"],
      jev_map: { yes: "x1", no: "x2" },
      at: new Date(T0).toISOString(),
    };
    const rk = await ruleKey(scene.kind, scene.scene);
    const rule = (outcome: string): Partial<Rule> => ({
      id: "rule:r",
      key: rk.key,
      status: "active",
      outcome,
    });
    const hit = await routeScene(
      deps(log, new FakeJev(), JEV_OFF, mkRules([rule("x2")])),
      scene,
      { action: null },
    );
    assert("by" in hit && hit.by === "rule" && hit.outcome === "x2");
    const odd = await routeScene(
      deps(log, new FakeJev(), JEV_OFF, mkRules([rule("free text")])),
      scene,
      { action: null },
    );
    assert("next" in odd && odd.next === "gate" && odd.note?.includes("outside"));
    // resume judge / gate: Jev is not asked again, whatever it would say
    const jev = new FakeJev();
    jev.answer = { score: 0.99 };
    const cfg = everyKindConfig;
    const j = await routeScene(deps(log, jev, cfg), scene, { action: null, resume: "judge" });
    const g = await routeScene(deps(log, jev, cfg), scene, { action: null, resume: "gate" });
    assertEquals([("next" in j) && j.next, ("next" in g) && g.next], ["judge", "gate"]);
    assertEquals(jev.calls.length, 0);
    // read-only prediction: settled / judge / gate, nothing logged
    const n = (await log.events()).length;
    assertEquals(await peekScene(mkRules([rule("x2")]), scene), "settled");
    assertEquals(await peekScene(mkRules(), scene), "judge");
    assertEquals(await peekScene(mkRules(), scene, "gate"), "gate");
    assertEquals(await peekScene(mkRules(), { ...scene, kind: "merge_approval" }), "gate");
    assertEquals((await log.events()).length, n);
  });
});

// ---- the review rule for judge results --------------------------------------------------------

Deno.test("a done WORK judge raises a review only with an answer: none_of_these, superseded and precedent_hit raise none", () => {
  const ev = (id: string, result: string): LogEvent[] => [
    {
      type: "issued",
      id,
      role: "orchestrator",
      session: "o1",
      task: "s1",
      kind: "WORK",
      detail: "judge",
      commands: [],
      accepts: [],
      input: null,
      issued_at: "2026-12-02T10:00:00.000Z",
    },
    { type: "done", id, done_at: "2026-12-02T10:01:00.000Z", result },
  ];
  assertEquals(pendingReview(ev("j", "ship")).map((p) => p.ref), ["judge:j"]);
  for (const r of JUDGE_NO_ANSWER) assertEquals(pendingReview(ev("j", r)), [], r);
});

// ---- R10(b) hasRule from the real events ---------------------------------------------------------

function judgeEvents(over: { refs?: string[]; result?: string; review?: boolean } = {}) {
  const evs: LogEvent[] = [
    {
      type: "issued",
      id: "j1",
      role: "orchestrator",
      session: "o1",
      task: "s1",
      kind: "WORK",
      detail: "judge",
      commands: [],
      accepts: [],
      input: null,
      refs: over.refs,
      issued_at: "2026-12-02T10:00:00.000Z",
    } as IssuedEvent,
  ];
  if (over.result) {
    evs.push({ type: "done", id: "j1", done_at: "2026-12-02T10:01:00.000Z", result: over.result });
  }
  if (over.review) {
    evs.push({
      type: "issued",
      id: "rr1",
      role: "orchestrator",
      session: "o1",
      kind: "RULE_REVIEW",
      detail: "judge:j1",
      commands: [],
      accepts: [],
      input: null,
      issued_at: "2026-12-02T10:02:00.000Z",
    } as IssuedEvent);
  }
  return evs;
}
const rule = (over: Partial<Rule>): Rule => ({
  id: "rule:x",
  key: "K",
  key_text: "{}",
  kind: "reversible_scene",
  condition: "c",
  scope: "s",
  exceptions: "e",
  outcome: "o",
  source: "gate",
  status: "active",
  created_by: "x",
  created_at: "2026-12-02T09:00:00.000Z",
  ...over,
});
const r10 = (evs: LogEvent[], rules: Rule[] | undefined) =>
  r10NoJudgment([], evs, { hasRule: judgmentHasRule(evs, rules) });

Deno.test("R10(b): hasRule is read from the key on the issued event, as of its issue time, without its own review's rule", () => {
  const evs = judgeEvents({ refs: ["key:K"], result: "ship", review: true });
  // no rule: pass for (b)
  let r = r10(evs, []);
  assertEquals([r.judgments, r.judgmentsWithRule, r.judgmentsWithoutRuleReview], [1, 0, 0]);
  // a rule of the same key active BEFORE the judgment was issued: a judgment on a scene with a rule
  r = r10(evs, [rule({})]);
  assertEquals(r.judgmentsWithRule, 1);
  assertEquals(r.status, "fail");
  // the rule its own review wrote (created after, by rr1) does not count; one written later neither
  r = r10(evs, [rule({ created_by: "rr1", created_at: "2026-12-02T10:03:00.000Z" })]);
  assertEquals(r.judgmentsWithRule, 0);
  r = r10(evs, [rule({ created_at: "2026-12-02T10:30:00.000Z" })]);
  assertEquals(r.judgmentsWithRule, 0);
  // another key never matches
  r = r10(evs, [rule({ key: "OTHER" })]);
  assertEquals(r.judgmentsWithRule, 0);
  // no key on the event, or the store unread: unknown, never pass
  for (const e of [judgeEvents({ result: "ship", review: true }), evs]) {
    const u = r10(e, e === evs ? undefined : []);
    assertEquals(u.status === "pass", false);
    assert(u.reasons.some((x) => x.includes("rule existence unknown")));
  }
  // a judgment with no review after it: fail; an open one: unknown
  assertEquals(
    r10(judgeEvents({ refs: ["key:K"], result: "ship" }), []).judgmentsWithoutRuleReview,
    0,
  );
  const noReview: LogEvent[] = [
    ...judgeEvents({ refs: ["key:K"], result: "ship" }),
    {
      type: "issued",
      id: "x1",
      role: "orchestrator",
      session: "o1",
      kind: "DISPATCH",
      commands: [],
      accepts: [],
      input: null,
      issued_at: "2026-12-02T10:05:00.000Z",
    } as IssuedEvent,
  ];
  assertEquals(r10(noReview, []).judgmentsWithoutRuleReview, 1);
  // judges closed without an answer are not judgments at all
  for (const result of JUDGE_NO_ANSWER) {
    const n = r10(judgeEvents({ refs: ["key:K"], result }), []);
    assertEquals([n.judgments, n.judgmentsWithoutRuleReview], [0, 0], result);
  }
});

Deno.test("sceneProblems: a hand-written event with a bad shape is named, not thrown", () => {
  assert(sceneProblems({ ...base(), answers: "nope" as unknown as string[] }).length > 0);
  assertEquals(sceneProblems(base()), []);
});
