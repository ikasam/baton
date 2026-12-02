// Stage B2, the report over the real judge flow: R5 and R10(b) read the events the flow wrote
// (the key from `refs`), and a judge whose recorded key does not match its scene writes no rule.

import { assert, assertEquals } from "./deps.ts";
import { computeReport } from "../src/report/report.ts";
import { expectJudge, REVIEW_SHIP, S, setup } from "./scene_support.ts";

const withSetup = (name: string, fn: (s: S) => Promise<void>) =>
  Deno.test(name, async () => {
    const s = await setup();
    try {
      await fn(s);
    } finally {
      await s.cleanup();
    }
  });

const rows = async (s: S) =>
  computeReport({
    now: s.h.ctx.clock().toISOString(),
    events: await s.events(),
    audit: [],
    requests: undefined,
    telemetry: undefined,
    sessions: [],
    ticksObserved: 0,
    supplied: {},
    rules: await s.rules.list(),
  });

withSetup(
  "report rows over the real judge flow: R5 is not failed (a judgment is no human decision), R10(b) counts one judgment with no rule and its review",
  async (s) => {
    await s.scene("s1", "reversible_scene", { t: "1" }, ["ship", "hold"]);
    const j = await expectJudge(s, "s1");
    assertEquals((await s.done(j.p.id, "ship")).code, 0);
    // the judgment is not a gate decision: R5 never fails for it
    const mid = await rows(s);
    assert(mid.find((r) => r.id === "R5")!.value !== "fail");
    const rr = await s.next();
    assertEquals(
      (await s.done(rr.p.id, "rule", "--file", await s.file("r.json", REVIEW_SHIP))).code,
      0,
    );
    const r = await rows(s);
    assertEquals(r.find((x) => x.id === "R5")!.value, "unknown"); // no gate in this flow
    const r10 = r.find((x) => x.id === "R10")!;
    const ev = r10.evidence as {
      judgments: number;
      judgmentsWithRule: number;
      judgmentsWithoutRuleReview: number;
      ruleStoreRead: boolean;
    };
    assertEquals(
      [ev.judgments, ev.judgmentsWithRule, ev.judgmentsWithoutRuleReview, ev.ruleStoreRead],
      [1, 0, 0, true],
    );
    // the same scene again is a rule hit: no second judgment, so the count stays at one
    await s.scene("s2", "reversible_scene", { t: "1" }, ["ship", "hold"]);
    assertEquals((await s.next()).p.kind, "WAIT");
    const again = (await rows(s)).find((x) => x.id === "R10")!.evidence as { judgments: number };
    assertEquals(again.judgments, 1);
  },
);

withSetup("a judge whose recorded key no longer matches its scene writes no rule", async (s) => {
  await s.scene("s1", "reversible_scene", { t: "2" }, ["ship", "hold"]);
  const j = await expectJudge(s, "s1");
  assertEquals((await s.done(j.p.id, "ship")).code, 0);
  const rr = await s.next();
  // the recorded key is altered after the fact (the log is rewritten by hand)
  const path = `${s.stateDir}/actions.jsonl`;
  const text = await Deno.readTextFile(path);
  const key = /"key:([0-9a-f]{64})"/.exec(text)![1];
  await Deno.writeTextFile(path, text.replace(`"key:${key}"`, `"key:${"0".repeat(64)}"`));
  const d = await s.done(rr.p.id, "rule", "--file", await s.file("r.json", REVIEW_SHIP));
  assertEquals(d.code, 1);
  assert(d.errs.join("\n").includes("no longer matches the scene"), d.errs.join());
  assertEquals(await s.rules.list(), []);
  // no_rule is still possible
  assertEquals((await s.done(rr.p.id, "no_rule")).code, 0);
});
