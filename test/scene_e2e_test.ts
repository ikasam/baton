// Stage B2, the scene -> gate path against a REAL scratch beads database (skipped without bd /
// BATON_TEST_BEADS_ROOT, like gate_e2e_test.ts): an approval scene is never judged, goes to a gate
// task in bd, the user's answer closes it, the review writes a rule, and the same scene is then a
// rule hit with no new gate. R4 reads pass.

import { assert, assertEquals } from "./deps.ts";
import { ActionLog } from "../src/log/actions.ts";
import { pendingReview } from "../src/core/review.ts";
import { GateStore } from "../src/gate/store.ts";
import { computeReport } from "../src/report/report.ts";
import { recordScene } from "../src/request/scene.ts";
import { RuleStore } from "../src/rules/store.ts";
import { BeadsStore } from "../src/store/beads.ts";
import { SessionRegistry } from "../src/log/sessions.ts";
import { bd, scratchDb, scratchSkipReason, tempDir } from "./scratch_db.ts";
import { FakeRuntime, harness, lastJson } from "./dispatch_support.ts";
import { addTurn } from "./gate_flow_support.ts";

const skip = await scratchSkipReason();
if (skip) console.log(`scene e2e test skipped: ${skip}`);

const ASK_FILE = JSON.stringify({
  decide: "Merge pull request 7",
  why: "No rule covers it and an approval is never decided by a classifier",
  effects: ["Merge it", "Leave it open"],
  recommend: { option: "approve", reason: "the checks passed" },
});
const REVIEW_FILE = JSON.stringify({
  condition: "the same pull request",
  scope: "merges",
  exceptions: "none",
  outcome: "approve",
  reason: "the user approved it",
});

Deno.test({
  name:
    "scene e2e (real bd): approval scene -> ASK -> gate -> answer -> RULE_REVIEW -> rule -> a hit",
  ignore: !!skip,
  fn: async () => {
    const db = await scratchDb();
    assert(typeof db !== "string");
    const stateDir = await tempDir();
    try {
      const registry = new SessionRegistry(`${stateDir}/sessions.json`);
      const h = harness({
        stateDir,
        beadsDir: db.beadsDir,
        makeStore: (o) => new BeadsStore(o),
        runtime: new FakeRuntime(registry),
      });
      const log = new ActionLog(`${stateDir}/actions.jsonl`, h.ctx.clock);
      const rules = new RuleStore(`${stateDir}/rules.json`);
      const gates = new GateStore({
        beadsDir: db.beadsDir,
        session: "probe",
        userName: "test-human",
      });
      const next = async () => {
        const r = await h.cli("next", "--as", "orchestrator", "--session", "o1");
        assertEquals(r.code, 0, r.errs.join("\n"));
        return lastJson(r.lines);
      };
      const done = (id: string, result: string, ...rest: string[]) =>
        h.cli("done", id, "--result", result, ...rest);
      const write = async (name: string, text: string) => {
        const p = `${stateDir}/${name}`;
        await Deno.writeTextFile(p, text);
        return p;
      };
      const scene = (id: string) =>
        recordScene(log, {
          id,
          session: "o1",
          kind: "merge_approval",
          scene: { pr: "7" },
          facts: { title: "Add the thing" },
          answers: ["approve", "reject"],
        });

      await scene("m1");
      const ask = await next();
      assertEquals([ask.kind, ask.detail], ["ASK", "scene:m1"]);
      const d = await done(ask.id, "filled", "--file", await write("ask.json", ASK_FILE));
      assertEquals(d.code, 0, d.errs.join("\n"));
      const open = await gates.list();
      assertEquals(open.length, 1);
      const gate = open[0].id;
      assertEquals([open[0].valid, open[0].approval, open[0].options], [
        true,
        true,
        ["approve", "reject"],
      ]);
      assertEquals((await next()).detail, `gate:${gate}`);

      await addTurn(stateDir, "t1", "o1", 5, "ans");
      const rcv = await next();
      assertEquals(rcv.kind, "RECEIVE");
      const ans = await done(rcv.id, `answer:${gate}`, "--answer", "approve");
      assertEquals(ans.code, 0, ans.errs.join("\n"));
      assertEquals(JSON.parse(await bd(db, "show", gate))[0].status, "closed");
      const rr = await next();
      assertEquals([rr.kind, rr.detail], ["RULE_REVIEW", `gate:${gate}`]);
      const rd = await done(rr.id, "rule", "--file", await write("review.json", REVIEW_FILE));
      assertEquals(rd.code, 0, rd.errs.join("\n"));
      const stored = await rules.list();
      assertEquals([stored.length, stored[0].source, stored[0].outcome], [1, "gate", "approve"]);
      assertEquals(pendingReview(await log.events()), []);

      // the same scene again: a rule hit, no new gate, no judge
      await scene("m2");
      assertEquals((await next()).kind, "WAIT");
      assertEquals((await gates.list()).length, 1);
      const routed = (await log.events()).filter((e) => e.type === "scene_routed");
      assertEquals(routed.map((e) => e.type === "scene_routed" ? e.by : ""), ["gate", "rule"]);
      const rows = computeReport({
        now: h.ctx.clock().toISOString(),
        events: await log.events(),
        audit: [],
        requests: undefined,
        telemetry: undefined,
        sessions: [],
        ticksObserved: 0,
        supplied: {},
        rules: await rules.list(),
      });
      assertEquals(rows.find((r) => r.id === "R4")!.value, "pass");
      assertEquals(rows.find((r) => r.id === "R5")!.value, "pass");
    } finally {
      await db.dispose();
      await Deno.remove(stateDir, { recursive: true });
    }
  },
});
