// Stage 2c, the completion criterion of the gate child: the whole gate flow against a REAL scratch
// beads database (skipped without bd / BATON_TEST_BEADS_ROOT, like dispatch_flow_test.ts):
//   other turn -> ASK -> `done filled` -> a gate task in bd -> RECEIVE answer with a fixed token ->
//   the gate is closed in bd -> RULE_REVIEW is the next action -> `done rule` -> rules.json holds
//   the rule -> the same scene again: a precedent HIT and no new gate; the report rows R4 and R5
//   read pass.

import { assert, assertEquals } from "./deps.ts";
import { ActionLog } from "../src/log/actions.ts";
import { pendingReview } from "../src/core/review.ts";
import { GateStore } from "../src/gate/store.ts";
import { computeReport } from "../src/report/report.ts";
import { RuleStore } from "../src/rules/store.ts";
import { BeadsStore } from "../src/store/beads.ts";
import { SessionRegistry } from "../src/log/sessions.ts";
import { bd, scratchDb, scratchSkipReason, tempDir } from "./scratch_db.ts";
import { FakeRuntime, harness, lastJson } from "./dispatch_support.ts";
import { addTurn } from "./gate_flow_support.ts";

const skip = await scratchSkipReason();
if (skip) console.log(`gate e2e test skipped: ${skip}`);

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

Deno.test({
  name:
    "gate e2e (real bd): other -> ASK -> gate -> answer -> RULE_REVIEW -> rule -> a hit, R4/R5 pass",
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
      // the human the gate is assigned to (bt-rcq.44: no human, no gate)
      h.ctx.env = (n) => (n === "BD_HUMAN" ? "human-e2e" : undefined);
      // no makeGateStore: the CLI uses the real GateStore on the scratch database
      const log = new ActionLog(`${stateDir}/actions.jsonl`, h.ctx.clock);
      const rules = new RuleStore(`${stateDir}/rules.json`);
      const gates = new GateStore({
        beadsDir: db.beadsDir,
        session: "probe",
        userName: "human-e2e",
      });
      const next = async () => {
        const r = await h.cli("next", "--as", "orchestrator", "--session", "o1");
        assertEquals(r.code, 0, r.errs.join("\n"));
        return { head: r.lines[0], p: lastJson(r.lines) };
      };
      const done = (id: string, result: string, ...rest: string[]) =>
        h.cli("done", id, "--result", result, ...rest);
      const write = async (name: string, text: string) => {
        const p = `${stateDir}/${name}`;
        await Deno.writeTextFile(p, text);
        return p;
      };
      const turn = async (key: string, minute: number, hash: string) => {
        await addTurn(stateDir, key, "o1", minute, hash);
        const r = await next();
        assert(r.head.startsWith(`ACTION RECEIVE ${key}`), r.head);
        return r.p.id;
      };

      // 1. an `other` turn, a precedent miss, an ASK
      const rcv1 = await turn("t1", 0, "h1");
      assertEquals((await done(rcv1, "other")).code, 0);
      const ask = await next();
      assertEquals([ask.p.kind, ask.p.detail], ["ASK", "t1"]);
      // 2. `done filled` creates a real gate task in bd
      const d = await done(ask.p.id, "filled", "--file", await write("ask.json", ASK_FILE));
      assertEquals(d.code, 0, d.errs.join("\n"));
      const open = await gates.list();
      assertEquals(open.length, 1);
      const gate = open[0].id;
      assertEquals([open[0].valid, open[0].state, open[0].beadsStatus], [true, "open", "open"]);
      assertEquals(open[0].createdBy, `ASK:${ask.p.id}`);
      const w = await next();
      assertEquals([w.p.kind, w.p.detail], ["WAIT", `gate:${gate}`]);

      // 3. the user answers with the fixed token: the gate task is closed in bd
      const rcv2 = await turn("t2", 5, "ans");
      const ans = await done(rcv2, `answer:${gate}`, "--answer", "A");
      assertEquals(ans.code, 0, ans.errs.join("\n"));
      const shown = JSON.parse(await bd(db, "show", gate))[0] as { status: string };
      assertEquals(shown.status, "closed");
      const view = await gates.get(gate);
      assertEquals([view?.state, view?.answer], ["answered", "A"]);
      assertEquals(pendingReview(await log.events()).map((p) => p.ref), [`gate:${gate}`]);

      // 4. RULE_REVIEW is the next action; `done rule` writes the rule
      const rr = await next();
      assertEquals([rr.p.kind, rr.p.detail, rr.p.task], ["RULE_REVIEW", `gate:${gate}`, gate]);
      const rd = await done(rr.p.id, "rule", "--file", await write("review.json", REVIEW_FILE));
      assertEquals(rd.code, 0, rd.errs.join("\n"));
      const stored = await rules.list();
      assertEquals(stored.length, 1);
      assertEquals([stored[0].created_by, stored[0].source, stored[0].status], [
        rr.p.id,
        "gate",
        "active",
      ]);
      assertEquals(pendingReview(await log.events()), []);
      const comments = JSON.parse(await bd(db, "comments", gate)) as { text: string }[];
      assertEquals(comments.filter((c) => c.text.startsWith("baton RULE_REVIEW")).length, 1);

      // 5. the same scene again: a precedent HIT and no new gate
      const rcv3 = await turn("t3", 10, "h1");
      assertEquals((await done(rcv3, "other")).code, 0);
      const after = await next();
      assertEquals(after.p.kind, "WAIT");
      assertEquals((await gates.list()).length, 1, "no second gate");
      const lookups = (await log.events()).filter((e) => e.type === "precedent");
      // the ASK's next, the re-check of `done filled` (both misses), and this hit
      assertEquals(lookups.length, 3);
      assert(lookups[0].type === "precedent" && !lookups[0].hit);
      assert(lookups[1].type === "precedent" && !lookups[1].hit);
      assert(lookups[2].type === "precedent" && lookups[2].hit);
      assertEquals(pendingReview(await log.events()), []);

      // 6. the report rows read the records: R4 and R5 are pass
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
      const value = (id: string) => rows.find((r) => r.id === id)!.value;
      assertEquals([value("R4"), value("R5")], ["pass", "pass"]);
      // the same events with the rule store unread: R4 cannot check re-confirmation
      const unread = computeReport({
        now: h.ctx.clock().toISOString(),
        events: await log.events(),
        audit: [],
        requests: undefined,
        telemetry: undefined,
        sessions: [],
        ticksObserved: 0,
        supplied: {},
      });
      assertEquals(unread.find((r) => r.id === "R4")!.value, "unknown");
    } finally {
      await db.dispose();
      await Deno.remove(stateDir, { recursive: true });
    }
  },
});
