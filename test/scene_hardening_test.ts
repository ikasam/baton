// Stage B3: the defects a read-only review found in the ladder's judge step: a crashed `done` leaves
// a routed scene's judge open; `next` routing is serialized with `done` and with another `next`;
// a rule outside the answers sends the scene to the gate for `done` as it does for routing.

import { assert, assertEquals } from "./deps.ts";
import { pendingReview } from "../src/core/review.ts";
import { JEV_OFF, unavailableJevPort } from "../src/classify/jev.ts";
import { routeScenes } from "../src/request/scene_flow.ts";
import { ruleKey } from "../src/rules/key.ts";
import { expectJudge, S, setup } from "./scene_support.ts";

const withSetup = (name: string, fn: (s: S) => Promise<void>) =>
  Deno.test(name, async () => {
    const s = await setup();
    try {
      await fn(s);
    } finally {
      await s.cleanup();
    }
  });

const judgesIssued = async (s: S, scene?: string) =>
  (await s.ofType("issued")).filter((e) =>
    e.kind === "WORK" && e.detail === "judge" && (scene === undefined || e.task === scene)
  );

async function addRule(s: S, fields: Record<string, string>, outcome: string, id: string) {
  const rk = await ruleKey("reversible_scene", fields);
  await s.rules.addRule({
    key: rk.key,
    key_text: rk.key_text,
    kind: "reversible_scene",
    condition: "c",
    scope: "s",
    exceptions: "none",
    outcome,
    source: "gate",
  }, id);
}

withSetup(
  "crash after `scene judged` and the llm routing record: `next` closes that judge and offers its review, not the next scene's judge",
  async (s) => {
    await s.scene("s1", "reversible_scene", { t: "1" }, ["ship", "hold"]);
    await s.scene("s2", "reversible_scene", { t: "2" }, ["ship", "hold"]);
    const j = await expectJudge(s, "s1");
    // `done` crashed after the intent and the routing record, before the close
    await s.log.exec({
      id: j.p.id,
      session: "o1",
      command: "scene judged s1 ship",
      ok: true,
      detail: "s1",
    });
    await s.log.sceneRouted({
      scene: "s1",
      session: "o1",
      by: "llm",
      outcome: "ship",
      action: j.p.id,
    });
    assertEquals((await s.log.actions()).get(j.p.id)!.done_at, undefined);
    const r = await s.next();
    assertEquals([r.p.kind, r.p.detail], ["RULE_REVIEW", `judge:${j.p.id}`], r.lines.join("\n"));
    assertEquals((await s.log.actions()).get(j.p.id)!.result, "ship");
    assertEquals((await judgesIssued(s)).map((e) => e.task), ["s1"], "no judge for s2 yet");
    assertEquals(pendingReview(await s.events()).length, 1);
    // once the review is done, s2 is judged
    assertEquals((await s.done(r.p.id, "no_rule")).code, 0);
    await expectJudge(s, "s2");
  },
);

withSetup("two concurrent `next` issue exactly one judge for a scene", async (s) => {
  await s.scene("s1", "reversible_scene", { t: "3" }, ["ship", "hold"]);
  for (let round = 0; round < 3; round++) {
    const rs = await Promise.all([
      s.h.cli("next", "--as", "orchestrator", "--session", "o1"),
      s.h.cli("next", "--as", "orchestrator", "--session", "o1"),
    ]);
    assertEquals(rs.map((r) => r.code), [0, 0]);
    assertEquals((await judgesIssued(s, "s1")).length, 1, `round ${round}`);
  }
  // the one open action is that judge
  assertEquals((await s.log.openAction("o1"))!.detail, "judge");
});

withSetup(
  "`next` racing `done`: the judgment is never closed as precedent_hit, one routing, no second judge",
  async (s) => {
    await s.scene("s1", "reversible_scene", { t: "4" }, ["ship", "hold"]);
    await s.scene("s2", "reversible_scene", { t: "5" }, ["ship", "hold"]);
    const j = await expectJudge(s, "s1");
    const [d, n] = await Promise.all([
      s.done(j.p.id, "ship"),
      s.h.cli("next", "--as", "orchestrator", "--session", "o1"),
    ]);
    assertEquals([d.code, n.code], [0, 0]);
    assertEquals((await s.log.actions()).get(j.p.id)!.result, "ship");
    assertEquals((await s.ofType("scene_routed")).length, 1);
    assertEquals(pendingReview(await s.events()).length, 1);
    assertEquals((await judgesIssued(s, "s2")).length, 0, "s2 waits behind the review");
  },
);

withSetup(
  "a stale pass never closes a judge its own judgment routed as precedent_hit (a rule written meanwhile)",
  async (s) => {
    await s.scene("s1", "reversible_scene", { t: "6" }, ["ship", "hold"]);
    const j = await expectJudge(s, "s1");
    const stale = await s.events(); // what an earlier `next` read, before the done committed
    await s.log.exec({
      id: j.p.id,
      session: "o1",
      command: "scene judged s1 ship",
      ok: true,
      detail: "s1",
    });
    await s.log.sceneRouted({
      scene: "s1",
      session: "o1",
      by: "llm",
      outcome: "ship",
      action: j.p.id,
    });
    await addRule(s, { t: "6" }, "hold", "rr-stale");
    const step = await routeScenes({
      log: s.log,
      rules: s.rules,
      session: "o1",
      events: stale,
      actions: await s.log.actions(),
      newId: () => "x-new",
      getJev: () => Promise.resolve({ config: JEV_OFF, port: unavailableJevPort }),
      write: true,
    });
    assertEquals(step.judge, undefined);
    assertEquals((await s.log.actions()).get(j.p.id)!.result, "ship");
    assertEquals((await s.ofType("scene_routed")).map((e) => e.by), ["llm"], "no rule routing");
  },
);

withSetup(
  "done refuses a judgment when a rule outside the answers exists: the scene goes to the gate",
  async (s) => {
    await s.scene("s1", "reversible_scene", { t: "7" }, ["ship", "hold"]);
    const j = await expectJudge(s, "s1");
    await addRule(s, { t: "7" }, "maybe", "rr-out");
    const d = await s.done(j.p.id, "ship");
    assertEquals(d.code, 1);
    assert(d.errs.join("\n").includes("outside the scene's answers"), d.errs.join("\n"));
    assertEquals((await s.log.actions()).get(j.p.id)!.result, "superseded");
    assert(
      !(await s.events()).some((e) => e.type === "exec" && e.command.startsWith("scene judged")),
    );
    assertEquals(await s.ofType("scene_routed"), []);
    assertEquals(pendingReview(await s.events()), []);
    // `next` routes the scene to the gate: an ASK whose id the precedent event names
    const a = await s.next();
    assertEquals([a.p.kind, a.p.detail], ["ASK", "scene:s1"], a.lines.join("\n"));
    const hit = (await s.ofType("precedent")).at(-1)!;
    assertEquals(hit.action, a.p.id);
  },
);

withSetup(
  "`next` with an open judge and a rule outside the answers replaces the judge by an ASK the precedent names",
  async (s) => {
    await s.scene("s1", "reversible_scene", { t: "8" }, ["ship", "hold"]);
    const j = await expectJudge(s, "s1");
    await addRule(s, { t: "8" }, "maybe", "rr-out2");
    const a = await s.next();
    assertEquals([a.p.kind, a.p.detail], ["ASK", "scene:s1"], a.lines.join("\n"));
    assert(a.p.id !== j.p.id);
    const acts = await s.log.actions();
    assertEquals(acts.get(j.p.id)!.result, "superseded");
    const look = (await s.ofType("precedent")).at(-1)!;
    assertEquals(look.action, a.p.id, "the precedent event names the ASK, not the judge");
    assertEquals(pendingReview(await s.events()), []);
  },
);
