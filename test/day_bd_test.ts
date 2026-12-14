// Child 7 (PR A) against a REAL scratch beads database (skipped without bd / BATON_TEST_BEADS_ROOT,
// like gate_e2e_test.ts): the E6 handoff reads the tasks of a worker that is not stopped through
// `BeadsStore.listSessionTasks`, and the open gates through the real `GateStore`.

import { assert, assertEquals } from "./deps.ts";
import { GateStore } from "../src/gate/store.ts";
import { BeadsStore } from "../src/store/beads.ts";
import { SessionRegistry } from "../src/log/sessions.ts";
import { bd, createIssue, scratchDb, scratchSkipReason, tempDir } from "./scratch_db.ts";
import { FakeRuntime, harness, lastJson } from "./dispatch_support.ts";
import { addTurn } from "./gate_flow_support.ts";
import { readDay } from "../src/day/state.ts";

const skip = await scratchSkipReason();
if (skip) console.log(`day bd test skipped: ${skip}`);

const ASK_FILE = JSON.stringify({
  decide: "How to treat the user's last message",
  why: "No result token fits and no rule decides it",
  effects: ["Treat it as a new feature request", "Treat it as a question to answer"],
  recommend: { option: "A", reason: "it names a deliverable" },
});

Deno.test({
  name: "day end (real bd): the handoff holds the task of an unconfirmed worker and the open gate",
  ignore: !!skip,
  fn: async () => {
    const db = await scratchDb();
    assert(typeof db !== "string");
    const stateDir = await tempDir();
    try {
      const registry = new SessionRegistry(`${stateDir}/sessions.json`);
      const runtime = new FakeRuntime(registry);
      const h = harness({
        stateDir,
        beadsDir: db.beadsDir,
        makeStore: (o) => new BeadsStore(o),
        runtime,
      });
      h.ctx.gateLock = { pollMs: 2, polls: 2000 };
      const gates = new GateStore({
        beadsDir: db.beadsDir,
        session: "probe",
        userName: "test-human",
      });
      const next = async () => {
        const r = await h.cli("next", "--as", "orchestrator", "--session", "o1");
        assertEquals(r.code, 0, r.errs.join("\n"));
        return { head: r.lines[0], p: lastJson(r.lines) };
      };
      const runNext = async (step: string) => {
        const r = await next();
        assert(r.head.startsWith(`ACTION RUN day:${step}`), r.head);
        const out = await h.exec(r.p.commands[0]);
        assertEquals(out.code, 0, out.errs.join("\n"));
      };

      // a worker that holds a task and never stops
      await registry.upsert({
        id: "w1",
        runtime: "fake",
        handle: "h-w1",
        cwd: "/work/project",
        env: {},
        model: "sonnet",
        agent_definition: "worker",
        role: "worker",
        state: "working",
      });
      runtime.states.set("h-w1", "working");
      const task = await createIssue(db, "held by the worker");
      await bd(db, "update", task, "-s", "hooked", "-a", "w1");

      // an open gate: an `other` turn, an ASK, `done filled`
      await addTurn(stateDir, "t1", "o1", 0, "h1");
      const rcv = await next();
      assert(rcv.head.startsWith("ACTION RECEIVE t1"), rcv.head);
      assertEquals((await h.cli("done", rcv.p.id, "--result", "other")).code, 0);
      const ask = await next();
      assertEquals(ask.p.kind, "ASK");
      await Deno.writeTextFile(`${stateDir}/ask.json`, ASK_FILE);
      const filled = await h.cli(
        "done",
        ask.p.id,
        "--result",
        "filled",
        "--file",
        `${stateDir}/ask.json`,
      );
      assertEquals(filled.code, 0, filled.errs.join("\n"));
      const gate = (await gates.list())[0].id;

      // the day end
      await addTurn(stateDir, "t2", "o1", 5, "h2");
      const rcv2 = await next();
      assert(rcv2.head.startsWith("ACTION RECEIVE t2"), rcv2.head);
      assertEquals((await h.cli("done", rcv2.p.id, "--result", "day_end")).code, 0);
      await runNext("e1");
      await runNext("e2");
      // E3 times out (the worker never reaches STOP): the injected clock passes the deadline
      const deadline = Date.parse((await readDay(stateDir)).e3_deadline!);
      let n = 0;
      h.ctx.clock = () => new Date(deadline + 60_000 + 1000 * n++);
      const t = await h.cli("tick", "--claude-dir", `${stateDir}/claude`);
      assertEquals(t.code, 0, t.errs.join("\n"));
      assertEquals((await readDay(stateDir)).phase, "E4");
      for (const s of ["e4", "e5", "e6"]) await runNext(s);

      const handoff = JSON.parse(await Deno.readTextFile(`${stateDir}/handoff.json`));
      const ids = (handoff.items as { id: string }[]).map((i) => i.id).sort();
      assertEquals(ids, [`held_task:${task}`, `open_gate:${gate}`, "unconfirmed_worker:w1"].sort());
      for (const i of handoff.items) assertEquals(i.consumed, false);
      assertEquals((await registry.get("w1"))?.state, "working"); // L6 is left alone
      await runNext("e7");
      await runNext("e8");
      assertEquals((await readDay(stateDir)).phase, "Off");
    } finally {
      await db.dispose();
      await Deno.remove(stateDir, { recursive: true });
    }
  },
});
