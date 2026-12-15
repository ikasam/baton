// `baton request withdraw`: the user rejects a request that was already accepted (bt-rcq.52).
// Accepted -> Rejected, counted as a rejection, the request task open again, the accept kept in L1.
// The CLI part runs on a real bd scratch DB (skipped without one).

import { assert, assertEquals } from "./deps.ts";
import { TEST_REQUEST_PREFIX } from "../src/request/fields.ts";
import { applyRequest, violatedTransitions } from "../src/request/request.ts";
import { RequestStore } from "../src/request/store.ts";
import { ActionLog } from "../src/log/actions.ts";
import { type CliContext, run } from "../src/cli/main.ts";
import { BeadsStore } from "../src/store/beads.ts";
import { bd, createIssue, scratchDb, scratchSkipReason, tempDir } from "./scratch_db.ts";

const REAL = "add a sentence to the docs";
const TEST = `${TEST_REQUEST_PREFIX} add a sentence to the docs`;
const USERS = ["user-a"];

Deno.test("withdraw_accept: only from Accepted, counted as a rejection, and the model's transitions hold", () => {
  const accepted = {
    st: "Accepted",
    crit: 1,
    due: 1,
    rejections: 0,
    wh: 1,
    received: true,
  } as const;
  const r = applyRequest(accepted, { name: "withdraw_accept", params: {} });
  assert(r.ok);
  assertEquals(r.state, { ...accepted, st: "Rejected", rejections: 1 });
  assertEquals(violatedTransitions(accepted, r.state), []);
  // the counter saturates like any rejection
  const twice = applyRequest({ ...accepted, rejections: 2 }, {
    name: "withdraw_accept",
    params: {},
  });
  assert(twice.ok);
  assertEquals(twice.state.rejections, 2);
  // every other state refuses it
  for (
    const st of [
      "Received",
      "Planned",
      "Working",
      "WaitingHuman",
      "AwaitingAcceptance",
      "Rejected",
    ] as const
  ) {
    assertEquals(
      applyRequest({ ...accepted, st }, { name: "withdraw_accept", params: {} }).ok,
      false,
      st,
    );
  }
  // an Accepted request still goes nowhere but Rejected
  assertEquals(
    violatedTransitions(accepted, { ...accepted, st: "Planned" }).includes(
      "Q_accepted_leaves_only_rejected",
    ),
    true,
  );
});

const skip = await scratchSkipReason();
if (skip) console.log(`request withdraw CLI test skipped: ${skip}`);

Deno.test({
  name: "request withdraw through the CLI: user actors, the test request, refusals, history kept",
  ignore: !!skip,
  fn: async () => {
    const db = await scratchDb();
    assert(typeof db !== "string");
    const stateDir = await tempDir();
    try {
      await Deno.writeTextFile(
        `${stateDir}/dispatch-policy.json`,
        JSON.stringify({ userActors: USERS }),
      );
      let tick = 0;
      let ids = 0;
      const err: string[] = [];
      const ctx: CliContext = {
        out: () => {},
        err: (l) => err.push(l),
        env: () => undefined,
        clock: () => new Date(Date.UTC(2029, 11, 1, 0, tick++)),
        newId: () => `a-${++ids}`,
        makeStore: (o) => new BeadsStore(o),
      };
      const base = ["--state-dir", stateDir, "--beads-dir", db.beadsDir, "--session", "o1"];
      const cli = (...args: string[]) => run([...args, ...base], ctx);
      const store = new RequestStore({ beadsDir: db.beadsDir, session: "o1", clock: ctx.clock });
      const accepted = async (criteria: string, action: string, by: string, test: boolean) => {
        const r = await store.receive({
          criteria,
          due: "2030-01-01T00:00:00.000Z",
          title: "a request",
          action,
        });
        assert(r.ok);
        const t = await createIssue(db, `work for ${action}`);
        assert((await store.plan(r.view.id, [t])).ok);
        await bd(db, "close", t);
        assertEquals((await store.advance(r.view.id))?.state.st, "AwaitingAcceptance");
        assertEquals(
          await cli("request", "accept", r.view.id, "--by", by, ...(test ? ["--test"] : [])),
          0,
          err.join(),
        );
        return r.view.id;
      };
      const real = await accepted(REAL, "a-r", "user-a", false);
      const test = await accepted(TEST, "a-t", "orchestrator", true);
      const before = await store.get(real);
      assertEquals(before?.state.st, "Accepted");
      assert(before?.acceptedAt !== undefined);
      assertEquals(before?.beadsStatus, "closed");

      // refusals write nothing: a non-user actor, the orchestrator on a real request (with or
      // without --test), and the orchestrator on a test request without --test
      assertEquals(await cli("request", "withdraw", real, "--by", "baton-rebuild"), 1);
      assertEquals(await cli("request", "withdraw", real, "--by", "orchestrator"), 1);
      assertEquals(await cli("request", "withdraw", real, "--by", "orchestrator", "--test"), 1);
      assertEquals(await cli("request", "withdraw", test, "--by", "orchestrator"), 1);
      assertEquals((await store.get(real))?.state.st, "Accepted");
      assertEquals((await store.get(test))?.state.st, "Accepted");

      // the user withdraws the acceptance of the real request
      assertEquals(await cli("request", "withdraw", real, "--by", "user-a"), 0, err.join());
      const w = await store.get(real);
      assert(w?.valid, String(w?.problems));
      assertEquals([w.state.st, w.state.rejections], ["Rejected", 1]);
      assertEquals(w.acceptedAt, undefined);
      assertEquals(w.beadsStatus, "open");
      // a request that is not Accepted refuses it (the model's `requires`)
      assertEquals(await cli("request", "withdraw", real, "--by", "user-a"), 1);

      // the orchestrator may do it for a test request with --test
      assertEquals(await cli("request", "withdraw", test, "--by", "orchestrator", "--test"), 0);
      assertEquals((await store.get(test))?.state.st, "Rejected");

      // the rejected request goes back to rework and is submitted and accepted again
      const again = await createIssue(db, "rework");
      assertEquals(await cli("request", "plan", real, again, "--session", "o1"), 0, err.join());
      await bd(db, "update", again, "-s", "in_progress");
      assertEquals((await store.advance(real))?.state.st, "Working");
      await bd(db, "close", again, "--force");
      assertEquals((await store.advance(real))?.state.st, "AwaitingAcceptance");
      assertEquals(await cli("request", "accept", real, "--by", "user-a"), 0, err.join());
      const redone = await store.get(real);
      assertEquals([redone?.state.st, redone?.state.rejections], ["Accepted", 1]);

      // the history keeps the accept before the withdraw
      const log = new ActionLog(`${stateDir}/actions.jsonl`, () => new Date(0));
      const decided = (await log.events()).filter((e) =>
        e.type === "exec" && e.command.startsWith("request_decided")
      ).map((e) => {
        const x = e as { command: string; ok: boolean };
        return `${x.command.replace(/ (a|bt|t)-?[a-z0-9.]+ /, " <id> ")} ${x.ok}`;
      });
      assertEquals(decided, [
        "request_decided <id> accept by=user-a true",
        "request_decided <id> accept by=orchestrator test true",
        "request_decided <id> withdraw by=baton-rebuild false",
        "request_decided <id> withdraw by=orchestrator false",
        "request_decided <id> withdraw by=orchestrator test false",
        "request_decided <id> withdraw by=orchestrator false",
        "request_decided <id> withdraw by=user-a true",
        "request_decided <id> withdraw by=user-a false",
        "request_decided <id> withdraw by=orchestrator test true",
        "request_decided <id> accept by=user-a true",
      ]);
    } finally {
      await db.dispose();
      await Deno.remove(stateDir, { recursive: true });
    }
  },
});
