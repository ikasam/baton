// The request lifecycle after RECEIVE (bt-rcq.31): plan links tasks, the tasks move the request to
// Working and AwaitingAcceptance, and an action carries the request id. Real bd on a scratch DB;
// skips with a message when bd or BATON_TEST_BEADS_ROOT is not available.

import { assert, assertEquals } from "./deps.ts";
import { RequestStore } from "../src/request/store.ts";
import { ActionLog } from "../src/log/actions.ts";
import { type CliContext, run } from "../src/cli/main.ts";
import { BeadsStore } from "../src/store/beads.ts";
import {
  bd,
  createIssue,
  type ScratchDb,
  scratchDb,
  scratchSkipReason,
  tempDir,
} from "./scratch_db.ts";

const skip = await scratchSkipReason();
if (skip) console.log(`request lifecycle tests skipped: ${skip}`);

const DUE = "2030-01-01T00:00:00.000Z";

async function withDb(fn: (db: ScratchDb, store: RequestStore) => Promise<void>) {
  const db = await scratchDb();
  assert(typeof db !== "string");
  try {
    await fn(
      db,
      new RequestStore({ beadsDir: db.beadsDir, session: "o1", clock: () => new Date(DUE) }),
    );
  } finally {
    await db.dispose();
  }
}

async function received(store: RequestStore): Promise<string> {
  const r = await store.receive({ criteria: "c", due: DUE, title: "a request", action: "a-1" });
  assert(r.ok);
  return r.view.id;
}

Deno.test({
  name: "request lifecycle: plan links the tasks; hooked starts work; all closed submits",
  ignore: !!skip,
  fn: () =>
    withDb(async (db, store) => {
      const req = await received(store);
      const t1 = await createIssue(db, "work one");
      const t2 = await createIssue(db, "work two");
      assertEquals(await store.requestOfTask(t1), null);

      const planned = await store.plan(req, [t1, t2]);
      assert(planned.ok);
      assertEquals(planned.view.state.st, "Planned");
      assertEquals(await store.requestOfTask(t1), req);
      assertEquals((await store.linkedTasks(req)).map((t) => t.id).sort(), [t1, t2].sort());

      // nothing left `open`: no change
      assertEquals((await store.advance(req))?.state.st, "Planned");

      await bd(db, "update", t1, "-s", "in_progress");
      const steps: string[] = [];
      const started = await store.advance(req, (s) => void steps.push(s));
      assertEquals(started?.state.st, "Working");
      assertEquals(steps, ["start_work"]);

      // one task closed, one not: still Working
      await bd(db, "close", t1);
      assertEquals((await store.advance(req))?.state.st, "Working");
      await bd(db, "close", t2);
      const submitted = await store.advance(req, (s) => void steps.push(s));
      assertEquals(submitted?.state.st, "AwaitingAcceptance");
      assertEquals(steps, ["start_work", "submit"]);
      // idempotent
      assertEquals((await store.advance(req))?.state.st, "AwaitingAcceptance");
    }),
});

Deno.test({
  name:
    "request lifecycle: a child of a linked task carries the request; plan refuses what it must",
  ignore: !!skip,
  fn: () =>
    withDb(async (db, store) => {
      const req = await received(store);
      const epic = await createIssue(db, "an epic", "-t", "epic");
      const child = await createIssue(db, "a child", "--parent", epic);
      assert((await store.plan(req, [epic])).ok);
      assertEquals(await store.requestOfTask(child), req);

      // refusals write nothing
      const other = await store.receive({ criteria: "c2", due: DUE, title: "two", action: "a-2" });
      assert(other.ok);
      const again = await store.plan(other.view.id, [epic]);
      assert(!again.ok && /already belongs/.test(again.reason));
      const none = await store.plan(other.view.id, []);
      assert(!none.ok);
      const onRequest = await store.plan(other.view.id, [req]);
      assert(!onRequest.ok && /request or a gate/.test(onRequest.reason));
      const missing = await store.plan(other.view.id, ["t-nope"]);
      assert(!missing.ok);
      assertEquals((await store.get(other.view.id))?.state.st, "Received");
      assertEquals(await store.requestOfTask(child), req);

      // a child that inherits request `req` cannot be planned for another request
      const inherited = await store.plan(other.view.id, [child]);
      assert(!inherited.ok && /already belongs/.test(inherited.reason));
      // the reverse order: a parent whose child already belongs to another request is refused
      const epic2 = await createIssue(db, "another epic", "-t", "epic");
      const child2 = await createIssue(db, "its child", "--parent", epic2);
      assert((await store.plan(other.view.id, [child2])).ok);
      const parent = await store.plan(req, [epic2]);
      assert(!parent.ok && /already belongs/.test(parent.reason));
      assertEquals(await store.requestOfTask(epic2), null);
      // a closed task is refused
      const done = await createIssue(db, "done already");
      await bd(db, "close", done);
      const closed = await store.plan(other.view.id, [done]);
      assert(!closed.ok && /closed/.test(closed.reason));
      assertEquals((await store.get(other.view.id))?.state.st, "Planned"); // (child2 above)

      // planning the same tasks again is idempotent
      const same = await store.plan(req, [epic]);
      assert(same.ok);
      assertEquals(same.view.state.st, "Planned");

      // the children of a linked EPIC are the work: the request follows them, not the EPIC alone
      assertEquals((await store.linkedTasks(req)).map((t) => t.id).sort(), [epic, child].sort());
      assertEquals((await store.advance(req))?.state.st, "Planned");
      await bd(db, "update", child, "-s", "in_progress");
      assertEquals((await store.advance(req))?.state.st, "Working");
      await bd(db, "close", child, "--force");
      assertEquals((await store.advance(req))?.state.st, "Working"); // the EPIC is still open
      await bd(db, "close", epic, "--force");
      assertEquals((await store.advance(req))?.state.st, "AwaitingAcceptance");
    }),
});

Deno.test({
  name:
    "request lifecycle through the CLI: plan, a worker's action carries the request, the request follows the task",
  ignore: !!skip,
  fn: () =>
    withDb(async (db, store) => {
      const stateDir = await tempDir();
      try {
        let tick = 0;
        let ids = 0;
        const out: string[] = [];
        const err: string[] = [];
        const ctx: CliContext = {
          out: (l) => out.push(l),
          err: (l) => err.push(l),
          env: () => undefined,
          clock: () => new Date(Date.UTC(2029, 11, 1, 0, tick++)),
          newId: () => `a-${++ids}`,
          makeStore: (o) => new BeadsStore(o),
        };
        const base = ["--state-dir", stateDir, "--beads-dir", db.beadsDir];
        const cli = async (...args: string[]) => {
          out.length = 0;
          err.length = 0;
          return await run([...args, ...base], ctx);
        };
        const req = await received(store);
        const task = await createIssue(db, "the work", "--assignee", "w1");
        await bd(db, "update", task, "-s", "in_progress");

        assertEquals(await cli("request", "plan", req, task, "--session", "o1"), 0, err.join());
        assertEquals((await store.get(req))?.state.st, "Planned");
        // a task that does not exist is refused, with a failed L1 record saying so
        assertEquals(await cli("request", "plan", req, "t-nope", "--session", "o1"), 1);

        assertEquals(await cli("next", "--as", "worker", "--session", "w1"), 0, err.join());
        const log = new ActionLog(`${stateDir}/actions.jsonl`, () => new Date(0));
        const issued = [...(await log.actions()).values()].filter((a) => a.session === "w1");
        assertEquals([issued[0].kind, issued[0].task, issued[0].request], ["WORK", task, req]);
        assertEquals((await store.get(req))?.state.st, "Working");

        await bd(db, "close", task, "--force");
        assertEquals(await cli("next", "--as", "orchestrator", "--session", "o1"), 0, err.join());
        assertEquals((await store.get(req))?.state.st, "AwaitingAcceptance");

        const execs = (await log.events()).filter((e) =>
          e.type === "exec" && e.command.startsWith("request_")
        ).map((e) =>
          (e as { command: string; ok: boolean }).command.split(" ").slice(0, 3).join(" ") +
          ((e as { ok: boolean }).ok ? "" : " (failed)")
        );
        assertEquals(execs, [
          `request_planned ${req} ${task}`,
          `request_planned ${req} t-nope (failed)`,
          `request_step ${req} start_work`,
          `request_step ${req} submit`,
        ]);
      } finally {
        await Deno.remove(stateDir, { recursive: true });
      }
    }),
});
