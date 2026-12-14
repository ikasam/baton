// The whole cycle day end -> day start against a REAL scratch beads database (skipped without bd /
// BATON_TEST_BEADS_ROOT, like day_bd_test.ts): one handoff item of EVERY kind of the closed table,
// all consumed before S9, the workers resumed, `running` at the end. The held task, the open gate
// and the S4 listing (a deferred task whose wake time passed, a task past its due) come from bd;
// the other kinds come from L1 (seeded under another orchestrator session so they stay open).

import { assert, assertEquals } from "./deps.ts";
import { GateStore } from "../src/gate/store.ts";
import { BeadsStore } from "../src/store/beads.ts";
import { SessionRegistry } from "../src/log/sessions.ts";
import { ActionLog } from "../src/log/actions.ts";
import { recordScene } from "../src/request/scene.ts";
import { bd, createIssue, scratchDb, scratchSkipReason, tempDir } from "./scratch_db.ts";
import { FakeRuntime, harness, lastJson } from "./dispatch_support.ts";
import { addTurn } from "./gate_flow_support.ts";
import { readDay } from "../src/day/state.ts";
import { CONSUMERS, type HandoffFile, writeHandoff } from "../src/day/handoff.ts";

const skip = await scratchSkipReason();
if (skip) console.log(`day start bd test skipped: ${skip}`);

const ASK_FILE = JSON.stringify({
  decide: "How to treat the user's last message",
  why: "No result token fits and no rule decides it",
  effects: ["Treat it as a new feature request", "Treat it as a question to answer"],
  recommend: { option: "A", reason: "it names a deliverable" },
});

Deno.test({
  name:
    "day end -> day start (real bd): one item of every kind, all consumed before S9, workers resumed, running",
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
      h.ctx.env = (n) =>
        n === "CLAUDE_CONFIG_DIR"
          ? `${stateDir}/claude`
          : n === "BD_HUMAN"
          ? "test-human"
          : undefined;
      const log = new ActionLog(`${stateDir}/actions.jsonl`, () => new Date(Date.UTC(2026, 11, 3)));
      const gates = new GateStore({
        beadsDir: db.beadsDir,
        session: "probe",
        userName: "test-human",
      });
      const nextAs = async (session: string) => {
        const r = await h.cli("next", "--as", "orchestrator", "--session", session);
        assertEquals(r.code, 0, r.errs.join("\n"));
        return { head: r.lines[0], p: lastJson(r.lines) };
      };
      const runAs = async (session: string, step: string) => {
        const r = await nextAs(session);
        assert(r.head.startsWith(`ACTION RUN day:${step}`), `${step}: ${r.head}`);
        const out = await h.exec(r.p.commands[0]);
        assertEquals(out.code, 0, `${step}: ${out.errs.join("\n")}`);
      };
      const worker = (id: string, state: "idle" | "working", l6: "working" = "working") => {
        runtime.states.set(`h-${id}`, state);
        return registry.upsert({
          id,
          runtime: "fake",
          handle: `h-${id}`,
          cwd: "/work/project",
          env: {},
          model: "sonnet",
          agent_definition: "worker",
          role: "worker",
          state: l6,
        });
      };
      await registry.upsert({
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
      runtime.states.set("h-o1", "working");

      // w1 holds a task and never stops; w2 is idle and stops
      await worker("w1", "working");
      await worker("w2", "idle");
      const held = await createIssue(db, "held by w1");
      await bd(db, "update", held, "-s", "hooked", "-a", "w1");

      // the rollover threshold while prohibited: rpend for S7
      await Deno.writeTextFile(
        `${stateDir}/rollover-evidence.json`,
        JSON.stringify({ threshold_reached: true, observed_at: h.ctx.clock().toISOString() }),
      );
      assert((await nextAs("o1")).head.startsWith("ACTION WAIT"));
      assertEquals((await readDay(stateDir)).rpend, true);

      // an open gate (a real gate task): an `other` turn, an ASK, `done filled`
      await addTurn(stateDir, "t1", "o1", 0, "h1");
      const rcv = await nextAs("o1");
      assert(rcv.head.startsWith("ACTION RECEIVE t1"), rcv.head);
      assertEquals((await h.cli("done", rcv.p.id, "--result", "other")).code, 0);
      const ask = await nextAs("o1");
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

      // the other kinds, seeded in L1 under another orchestrator session
      await recordScene(log, {
        id: "scene-1",
        session: "o1",
        kind: "kind_a",
        scene: { f: "x" },
        facts: { note: "facts" },
        answers: ["A", "B"],
      });
      await log.gateClosed({
        gate: "g-1",
        session: "o9",
        token: "A",
        actor: "user",
        source: "baton",
      });
      await log.receiveOther({ action: "a-oth", session: "o9", turn: "turn-q" });
      for (
        const [id, kind, detail] of [
          ["a-ask", "ASK", "turn-q"],
          ["a-judge", "WORK", "judge"],
          ["a-recv", "RECEIVE", "turn-r"],
          ["a-disp", "DISPATCH", "w9"],
        ] as const
      ) {
        await log.issue({
          id,
          role: "orchestrator",
          session: "o9",
          task: kind === "WORK" ? "scene-j" : "t9",
          kind,
          detail,
          commands: [],
          accepts: ["ok"],
          input: {},
        });
      }

      // ---- the day end ----
      await addTurn(stateDir, "t2", "o1", 5, "h2");
      const rcv2 = await nextAs("o1");
      assert(rcv2.head.startsWith("ACTION RECEIVE t2"), rcv2.head);
      assertEquals((await h.cli("done", rcv2.p.id, "--result", "day_end")).code, 0);
      await runAs("o1", "e1");
      await runAs("o1", "e2");
      const deadline = Date.parse((await readDay(stateDir)).e3_deadline!);
      const w2 = await h.cli("next", "--as", "worker", "--session", "w2");
      assert(w2.lines[0].startsWith("ACTION STOP day_end"), w2.lines[0]);
      let n = 0;
      h.ctx.clock = () => new Date(deadline + 60_000 + 1000 * n++);
      const t = await h.cli("tick", "--claude-dir", `${stateDir}/claude`);
      assertEquals(t.code, 0, t.errs.join("\n"));
      assertEquals((await readDay(stateDir)).phase, "E4");
      for (const s of ["e4", "e5", "e6", "e7", "e8"]) await runAs("o1", s);
      assertEquals((await readDay(stateDir)).phase, "Off");

      const handoff = JSON.parse(
        await Deno.readTextFile(`${stateDir}/handoff.json`),
      ) as HandoffFile;
      const kinds = [...new Set(handoff.items.map((i) => i.kind))].sort();
      assertEquals(kinds, Object.keys(CONSUMERS).sort());
      assertEquals(handoff.items.length, 11);
      for (const i of handoff.items) assertEquals(i.consumed, false);
      // two of the open things are closed meanwhile
      await log.done("a-judge", "A");
      await log.done("a-disp", "ok");
      await writeHandoff(stateDir, handoff);

      // ---- the day start, by a new session, a few days later ----
      // S4's subjects (created now so the day end's dispatch view never saw them): a deferred task
      // whose wake time has passed by then, and a task past its due
      const wake = await createIssue(db, "wake me");
      await bd(db, "defer", wake, "--until", "2026-12-05");
      const late = await createIssue(db, "late one", "--due", "2026-12-04");
      h.ctx.clock = () => new Date(Date.UTC(2026, 11, 6, 9, 0, n++));
      for (const s of ["s1", "s2", "s3", "s4"]) await runAs("o2", s);
      const s4 = (await log.events()).find((e) =>
        e.type === "exec" && e.command.includes(" s4 ") && e.command.endsWith("listed")
      );
      assert(s4 && s4.type === "exec");
      const listed = JSON.parse(s4.detail!) as { wake_due: string[]; overdue: string[] };
      assertEquals(listed.wake_due, [wake]);
      assert(listed.overdue.includes(late), JSON.stringify(listed));
      for (const s of ["s5", "s6", "s6", "s7"]) await runAs("o2", s);
      assertEquals(runtime.resumes, ["w2"]); // w1 is unconfirmed (L6 working): never resumed
      assertEquals((await registry.get("o1"))?.state, "retired");
      let guard = 0;
      while ((await readDay(stateDir)).phase === "S8" && guard++ < 30) await runAs("o2", "s8");
      assertEquals((await readDay(stateDir)).phase, "S9");
      for (const s of ["s9", "s10"]) await runAs("o2", s);
      assertEquals((await readDay(stateDir)).phase, "Running");

      const done = JSON.parse(await Deno.readTextFile(`${stateDir}/handoff.json`)) as HandoffFile;
      const verdicts = Object.fromEntries(done.items.map((i) => [i.id, i.consumed && i.outcome]));
      assertEquals(verdicts[`held_task:${held}`], "open"); // still hooked: taken over
      assertEquals(verdicts[`open_gate:${gate}`], "open"); // still waiting for the user
      assertEquals(verdicts["unconfirmed_worker:w1"], "resolved"); // running: treated as working
      assertEquals(verdicts["pending_rollover:orchestrator"], "resolved");
      assertEquals(verdicts["open_judge:a-judge"], "resolved");
      assertEquals(verdicts["open_dispatch:a-disp"], "resolved");
      assertEquals(done.items.every((i) => i.consumed), true);
      assertEquals(JSON.parse(await Deno.readTextFile(`${stateDir}/trigger.json`)).enabled, true);
      assertEquals((await registry.get("w2"))?.state, "resuming");
      assertEquals((await registry.get("w1"))?.state, "working");
    } finally {
      await db.dispose();
      await Deno.remove(stateDir, { recursive: true });
    }
  },
});
