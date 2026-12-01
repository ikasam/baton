// Acceptance: an orchestrator dispatches open tasks to workers through `next --as orchestrator`
// and the printed `dispatch` lines only (fake runtime, scratch beads database); the workers and
// the orchestrator are notified and pull with `next`; no wake-up is empty (R14).
import { assert, assertEquals } from "./deps.ts";
import { ActionLog } from "../src/log/actions.ts";
import { SessionRegistry } from "../src/log/sessions.ts";
import { BeadsStore } from "../src/store/beads.ts";
import { r14EmptyWakeups } from "../src/report/metrics.ts";
import { createIssue, scratchDb, scratchSkipReason, tempDir } from "./scratch_db.ts";
import { FakeRuntime, harness, lastJson } from "./dispatch_support.ts";

const skip = await scratchSkipReason();
if (skip) console.log(`dispatch flow test skipped: ${skip}`);

Deno.test({
  name:
    "dispatch flow: two tasks to two workers, a close wakes the orchestrator, the third goes out",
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
      const log = new ActionLog(`${stateDir}/actions.jsonl`, h.ctx.clock);
      const store = new BeadsStore({ beadsDir: db.beadsDir, session: "probe" });
      const status = async (id: string) => (await store.getTask(id))?.state.status;
      for (const title of ["task one", "task two", "task three"]) await createIssue(db, title);
      // the orchestrator session is registered and idle (the user's own session)
      await registry.upsert({
        id: "orch",
        runtime: "fake",
        handle: "h-orch",
        cwd: "/w",
        env: {},
        model: "m",
        agent_definition: "",
        role: "orchestrator",
        state: "waiting",
      });
      runtime.states.set("h-orch", "idle");

      const orchNext = async () => {
        const r = await h.cli("next", "--as", "orchestrator", "--session", "orch");
        assertEquals(r.code, 0, r.errs.join("\n"));
        return lastJson(r.lines);
      };
      const workerNext = async (s: string) => {
        const r = await h.cli("next", "--as", "worker", "--session", s);
        assertEquals(r.code, 0, r.errs.join("\n"));
        return lastJson(r.lines);
      };
      const dispatchOne = async () => {
        const a = await orchNext();
        assertEquals(a.kind, "DISPATCH", JSON.stringify(a));
        const r = await h.exec(a.commands[0]);
        assertEquals(r.code, 0, r.errs.join("\n"));
        assertEquals((await h.exec(a.done!.replace("<value>", "ok"))).code, 0);
        return a;
      };

      // 1-2. two dispatches, each to a new worker; both are notified
      const d1 = await dispatchOne();
      const d2 = await dispatchOne();
      assertEquals([d1.detail, d2.detail], ["w-1", "w-2"]);
      assertEquals(new Set([d1.task, d2.task]).size, 2);
      assertEquals(runtime.notifies, ["h-w-1", "h-w-2"]);
      for (const t of [d1.task!, d2.task!]) assertEquals(await status(t), "Hooked");

      // 3. the third task has to wait: both workers are busy
      const w = await orchNext();
      assertEquals([w.kind, w.detail], ["WAIT", "no_capacity"]);
      assertEquals(runtime.notifies.length, 2, "a WAIT notifies nobody");

      // 4. w-1 pulls, works and finishes; the orchestrator is notified of its free worker
      let a = await workerNext("w-1");
      assertEquals([a.kind, a.task], ["RUN", d1.task]);
      runtime.states.set("h-w-1", "working");
      assertEquals((await h.exec(a.commands[0])).code, 0);
      assertEquals((await h.exec(a.done!.replace("<value>", "ok"))).code, 0);
      a = await workerNext("w-1");
      assertEquals(a.kind, "WORK");
      runtime.states.set("h-w-1", "idle");
      assertEquals((await h.cli("done", a.id, "--result", "done")).code, 0);
      assertEquals(await status(d1.task!), "Closed");
      assertEquals(runtime.notifies, ["h-w-1", "h-w-2", "h-orch"]);

      // w-2 pulls its task too (its notify was the first wake-up of that session)
      const b = await workerNext("w-2");
      assertEquals([b.kind, b.task], ["RUN", d2.task]);

      // 5. the orchestrator's next proceeds: the third task goes to the freed w-1
      const d3 = await dispatchOne();
      assertEquals([d3.detail, await status(d3.task!)], ["w-1", "Hooked"]);
      assertEquals(runtime.notifies, ["h-w-1", "h-w-2", "h-orch", "h-w-1"]);
      assertEquals(runtime.created.length, 2, "the freed worker was reused, none created");
      const c = await workerNext("w-1");
      assertEquals([c.kind, c.task], ["RUN", d3.task]);

      // R14: every notify was followed by a first next that was not WAIT
      const events = await log.events();
      const r14 = r14EmptyWakeups(events, { ticksObserved: 0 });
      assertEquals(r14.notifies, 4);
      assertEquals(r14.emptyWakeups, []);
      assertEquals(r14.unknown, []);
      // exactly one dispatch exec per task, none for a WAIT
      const execs = events.filter((e) => e.type === "exec" && e.command.startsWith("dispatch "));
      assertEquals(execs.length, 3);
    } finally {
      await db.dispose();
      await Deno.remove(stateDir, { recursive: true });
    }
  },
});
