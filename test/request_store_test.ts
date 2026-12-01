// The request store and the whole path against a scratch beads DB (real bd). Skips with a
// message when bd or BATON_TEST_BEADS_ROOT is not available.

import { assert, assertEquals } from "./deps.ts";
import { AuditStore } from "../src/audit/audit.ts";
import { type CliContext, run } from "../src/cli/main.ts";
import { BeadsStore } from "../src/store/beads.ts";
import { RequestStore } from "../src/request/store.ts";
import {
  bd,
  createIssue,
  type ScratchDb,
  scratchDb,
  scratchSkipReason,
  tempDir,
} from "./scratch_db.ts";

const skip = await scratchSkipReason();
if (skip) console.log(`request store tests skipped: ${skip}`);

const DUE = "2030-01-01T00:00:00.000Z";
const input = (action: string) => ({
  criteria: "the report prints R1-R16",
  due: DUE,
  title: "a request",
  action,
});

async function withDb(
  fn: (beadsDir: string, db: ScratchDb) => Promise<void>,
) {
  const db = await scratchDb();
  assert(typeof db !== "string");
  try {
    await fn(db.beadsDir, db);
  } finally {
    await db.dispose();
  }
}

Deno.test({
  name:
    "request store: only RECEIVE creates; fixed fields survive reject -> planned; tampering is invalid",
  ignore: !!skip,
  fn: () =>
    withDb(async (beadsDir, db) => {
      const store = new RequestStore({
        beadsDir,
        session: "o1",
        clock: () => new Date("2029-12-31T00:00:00Z"),
      });
      const r = await store.receive(input("a-1"));
      assert(r.ok);
      assertEquals(r.view.state.st, "Received");
      assertEquals([r.view.state.crit, r.view.state.due], ["the report prints R1-R16", DUE]);
      // idempotent per RECEIVE action id: a retry returns the same task
      const again = await store.receive(input("a-1"));
      assert(again.ok && again.view.id === r.view.id);
      assertEquals((await store.list()).length, 1);

      const id = r.view.id;
      const step = async (n: Parameters<RequestStore["apply"]>[1]) => {
        const o = await store.apply(id, n);
        assert(o.ok, o.ok ? "" : o.reason);
        return o.view;
      };
      await step("plan");
      await step("start_work");
      assertEquals((await step("wait_human")).state.wh, 1);
      await step("resume_work");
      await step("submit");
      const rej = await step("reject");
      assertEquals([rej.state.st, rej.state.rejections], ["Rejected", 1]);
      const back = await step("replan");
      assertEquals(back.state.st, "Planned");
      assertEquals([back.state.crit, back.state.due], [r.view.state.crit, r.view.state.due]);

      // refused writes: transitions the model does not have, and the fixed fields
      const bad = await store.apply(id, "accept");
      assert(!bad.ok);
      for (
        const k of ["request_criteria", "request_due", "request_created_by", "request_fixed_sha256"]
      ) {
        const o = await store.update(id, { metadata: { [k]: "changed" } });
        assert(!o.ok && o.reason.includes("fixed"), k);
      }
      assert(!(await store.update(id, { metadata: { request_state: "Accepted" } })).ok);
      assert(!(await store.update(id, { metadata: { whatever: "x" } })).ok);
      assert((await store.update(id, { metadata: { request_note_x: "ok" } })).ok);
      // the same value is not a change
      assert(
        (await store.update(id, { metadata: { request_criteria: "the report prints R1-R16" } })).ok,
      );

      await step("start_work");
      await step("submit");
      const acc = await step("accept");
      assertEquals([acc.state.st, acc.beadsStatus, acc.acceptedAt], [
        "Accepted",
        "closed",
        "2029-12-31T00:00:00.000Z",
      ]);
      assert(!(await store.apply(id, "reject")).ok); // accepted is final
      const read = await store.get(id);
      assertEquals([read?.state.crit, read?.state.due], [r.view.state.crit, r.view.state.due]);

      // a task labeled request that RECEIVE did not create is invalid and never written
      const raw = await createIssue(db, "sneaky", "-l", "request");
      const v = await store.get(raw);
      assert(v && !v.valid);
      assert(!(await store.apply(raw, "plan")).ok);
      // a request edited outside baton (criteria changed through bd) is detected by its hash
      const r2 = await store.receive(input("a-2"));
      assert(r2.ok);
      await bd(db, "update", r2.view.id, "--set-metadata", "request_criteria=weaker criteria");
      const after = await store.get(r2.view.id);
      assert(after && !after.valid && after.problems.some((p) => p.includes("hash")));
      assert(!(await store.apply(r2.view.id, "plan")).ok);
    }),
});

Deno.test({
  name: "request lifecycle end to end: RECEIVE -> accepted -> report (unobserved rows unknown)",
  ignore: !!skip,
  fn: () =>
    withDb(async (beadsDir) => {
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
        const base = ["--state-dir", stateDir, "--beads-dir", beadsDir];
        const cli = async (...args: string[]) => {
          out.length = 0;
          err.length = 0;
          return await run([...args, ...base], ctx);
        };

        // a human turn typed in the orchestrator session, recorded by the audit
        await new AuditStore(stateDir).append([{
          type: "human_turn",
          key: "turn-1",
          session: "o1",
          at: "2029-11-30T00:00:00.000Z",
          text_hash: "h",
          source: "user",
          request: null,
        }]);
        assertEquals(await cli("next", "--as", "orchestrator", "--session", "o1"), 0);
        assert(out[0].startsWith("ACTION RECEIVE turn-1"), out[0]);
        const firstId = JSON.parse(out.at(-1)!).id;
        // the same action while it is open; then no second RECEIVE for the same turn
        await cli("next", "--as", "orchestrator", "--session", "o1");
        assertEquals(JSON.parse(out.at(-1)!).id, firstId);

        const file = `${stateDir}/new_request.json`;
        await Deno.writeTextFile(file, JSON.stringify({ criteria: "do the thing", due: DUE }));
        assertEquals(
          await cli("done", firstId, "--result", "new_request", "--file", file),
          0,
          err.join(),
        );
        assertEquals(await cli("next", "--as", "orchestrator", "--session", "o1"), 0);
        assert(out[0].startsWith("ACTION WAIT"), out[0]); // the turn is referenced: no second RECEIVE

        const store = new RequestStore({ beadsDir, session: "o1", clock: ctx.clock });
        const [req] = await store.list();
        assertEquals(req.state.st, "Received");
        for (const n of ["plan", "start_work", "submit", "accept"] as const) {
          const o = await store.apply(req.id, n);
          assert(o.ok, o.ok ? "" : o.reason);
        }

        assertEquals(await cli("report"), 0, err.join());
        const report = JSON.parse(out[0]) as {
          rows: { id: string; value: unknown; evidence: Record<string, unknown> }[];
        };
        const byId = new Map(report.rows.map((r) => [r.id, r]));
        assertEquals(
          report.rows.map((r) => r.id),
          Array.from({ length: 16 }, (_, i) => `R${i + 1}`),
        );
        assertEquals(byId.get("R1")?.value, 1);
        // observed nothing about L2 coverage, L3 user events, incidents, crons, billing: unknown
        for (const id of ["R2", "R3", "R4", "R5", "R7", "R9", "R16"]) {
          assertEquals(byId.get(id)?.value, "unknown", id);
        }
        assertEquals(byId.get("R12")?.value, "unknown"); // the policy flag was not read
        assert(/^R16\s+unknown/m.test(out.join("\n")));
        await Deno.writeTextFile(
          `${stateDir}/policy.json`,
          JSON.stringify({ orchestrator_midday_rollover: "prohibited" }),
        );
        await cli("report");
        const again = JSON.parse(out[0]) as { rows: { id: string; value: unknown }[] };
        assertEquals(again.rows.find((r) => r.id === "R12")?.value, "n/a");
      } finally {
        await Deno.remove(stateDir, { recursive: true });
      }
    }),
});

Deno.test({
  name: "request store (real bd): a title that starts with `-` is created; zone-less due refused",
  ignore: !!skip,
  fn: () =>
    withDb(async (beadsDir) => {
      const store = new RequestStore({
        beadsDir,
        session: "o1",
        clock: () => new Date("2029-12-31T00:00:00Z"),
      });
      // the title as given (it begins with `-`) and the default title of a bulleted criteria
      const r = await store.receive({ ...input("a-dash"), title: "--force tests" });
      assert(r.ok, r.ok ? "" : r.reason);
      assert(!r.view.title.startsWith("-"), r.view.title);
      const bullets = await store.receive({
        criteria: "- tests pass\n- docs updated",
        due: DUE,
        title: "- tests pass",
        action: "a-bullet",
      });
      assert(bullets.ok, bullets.ok ? "" : bullets.reason);
      assertEquals(bullets.view.state.crit, "- tests pass\n- docs updated");
      for (const due of ["2030-01-01", "2030-01-01T00:00:00", "2030-01-01T00:00", "tomorrow"]) {
        const bad = await store.receive({ ...input(`a-${due}`), due });
        assert(!bad.ok, due);
      }
      assert((await store.receive({ ...input("a-z"), due: "2030-01-01T09:00:00+09:00" })).ok);
    }),
});
