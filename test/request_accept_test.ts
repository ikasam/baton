// Who may accept or reject a request (gate bt-4th = A, bt-rcq.31): the pure rule, the report's
// treatment of a test request, and the CLI on a real bd scratch DB (skipped without one).

import { assert, assertEquals } from "./deps.ts";
import { mayDecide } from "../src/request/acceptance.ts";
import { isTestRequest, TEST_REQUEST_PREFIX } from "../src/request/fields.ts";
import { RequestStore } from "../src/request/store.ts";
import { requestFacts } from "../src/report/facts.ts";
import { ActionLog } from "../src/log/actions.ts";
import { type CliContext, run } from "../src/cli/main.ts";
import { BeadsStore } from "../src/store/beads.ts";
import { bd, createIssue, scratchDb, scratchSkipReason, tempDir } from "./scratch_db.ts";

const REAL = "add a sentence to the docs";
const TEST = `${TEST_REQUEST_PREFIX} add a sentence to the docs`;
const USERS = ["user-a"];

Deno.test("mayDecide: a real request only by a user actor", () => {
  assertEquals(mayDecide({ criteria: REAL, by: "user-a", userActors: USERS, test: false }), {
    ok: true,
    test: false,
  });
  for (const by of ["orchestrator", "baton-rebuild", "codex-audit"]) {
    const r = mayDecide({ criteria: REAL, by, userActors: USERS, test: by === "orchestrator" });
    assertEquals(r.ok, false, by);
  }
  // the orchestrator cannot take a real request with --test either
  const o = mayDecide({ criteria: REAL, by: "orchestrator", userActors: USERS, test: true });
  assert(!o.ok && /not marked/.test(o.reason));
});

Deno.test("mayDecide: a test request by the orchestrator with --test, recorded as a test", () => {
  assertEquals(mayDecide({ criteria: TEST, by: "orchestrator", userActors: USERS, test: true }), {
    ok: true,
    test: true,
  });
  // not without --test, and not as another actor
  assert(!mayDecide({ criteria: TEST, by: "orchestrator", userActors: USERS, test: false }).ok);
  assert(!mayDecide({ criteria: TEST, by: "baton-rebuild", userActors: USERS, test: true }).ok);
  // the user may decide it too, but --test is not theirs
  assertEquals(mayDecide({ criteria: TEST, by: "user-a", userActors: USERS, test: false }), {
    ok: true,
    test: false,
  });
  assert(!mayDecide({ criteria: TEST, by: "user-a", userActors: USERS, test: true }).ok);
});

Deno.test("mayDecide: no user actor configured, and an empty --by", () => {
  const none = mayDecide({ criteria: REAL, by: "user-a", userActors: [], test: false });
  assert(!none.ok && /no user actor/.test(none.reason));
  assert(!mayDecide({ criteria: REAL, by: "", userActors: USERS, test: false }).ok);
  assert(!mayDecide({ criteria: REAL, by: " user-a", userActors: USERS, test: false }).ok);
  assert(isTestRequest(TEST) && !isTestRequest(` ${TEST}`) && !isTestRequest(REAL));
});

Deno.test("requestFacts: a valid test request is outside R1/R2/R8 only; an invalid marked one is not", () => {
  const view = (id: string, crit: string, valid = true, wh = 0) => ({
    id,
    title: "t",
    valid,
    problems: valid ? [] : ["fixed fields changed"],
    state: { st: "Accepted", crit, due: "2030-01-01T00:00:00.000Z", wh, rejections: 0 },
    createdBy: `RECEIVE:a-${id}`,
    acceptedAt: "2029-12-31T00:00:00.000Z",
    beadsStatus: "closed",
  });
  // deno-lint-ignore no-explicit-any
  const facts = (vs: unknown[]) => requestFacts(vs as any, []);

  // a valid test request: in all/usable (R3 sees it), not in inScope (R1/R2/R8)
  const f = facts([view("r1", REAL), view("t1", TEST, true, 2)]);
  assertEquals(f.all.map((x) => x.id), ["r1", "t1"]);
  assertEquals(f.usable.map((x) => x.id), ["r1", "t1"]);
  assertEquals(f.testRequests, ["t1"]);
  assertEquals(f.inScope.map((x) => x.id), ["r1"]);
  assertEquals(f.accepted.map((x) => x.id), ["r1"]);
  assertEquals(f.pending, 0);
  // the test request is cross-checked as well (no RECEIVE event in this fixture)
  assertEquals(f.cross.requestWithoutReceive.sort(), ["r1", "t1"]);

  // an invalid request carrying the marker stays unusable evidence: R1 cannot settle
  const bad = facts([view("r1", REAL), view("x1", TEST, false)]);
  assertEquals(bad.testRequests, []);
  assertEquals(bad.unusable.map((u) => u.id), ["x1"]);
  assertEquals(bad.settled, false);

  // only test requests: nothing is in scope, so R1/R2 are not defined
  assertEquals(facts([view("t1", TEST)]).settled, false);
});

const skip = await scratchSkipReason();
if (skip) console.log(`request accept CLI test skipped: ${skip}`);

Deno.test({
  name: "request accept|reject through the CLI: user actors, the test request, refusals recorded",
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
      const awaiting = async (criteria: string, action: string): Promise<string> => {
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
        return r.view.id;
      };
      const real = await awaiting(REAL, "a-r");
      const test = await awaiting(TEST, "a-t");

      // refusals: nothing is written to the request
      assertEquals(await cli("request", "accept", real, "--by", "orchestrator", "--test"), 1);
      assertEquals(await cli("request", "accept", real, "--by", "baton-rebuild"), 1);
      assertEquals(await cli("request", "accept", test, "--by", "orchestrator"), 1);
      assertEquals((await store.get(real))?.state.st, "AwaitingAcceptance");
      assertEquals((await store.get(test))?.state.st, "AwaitingAcceptance");

      // the user accepts the real one; a reject counts a re-request
      assertEquals(await cli("request", "accept", real, "--by", "user-a"), 0, err.join());
      const accepted = await store.get(real);
      assertEquals(accepted?.state.st, "Accepted");
      assert(accepted?.acceptedAt !== undefined);
      // a second decision on a settled request is refused by the model
      assertEquals(await cli("request", "accept", real, "--by", "user-a"), 1);

      assertEquals(await cli("request", "reject", test, "--by", "orchestrator", "--test"), 0);
      assertEquals((await store.get(test))?.state.st, "Rejected");

      // a rejected request is planned again with new work, and can be accepted after it
      const again = await createIssue(db, "rework");
      assertEquals(await cli("request", "plan", test, again, "--session", "o1"), 0, err.join());
      assertEquals((await store.get(test))?.state.st, "Planned");
      await bd(db, "update", again, "-s", "in_progress");
      assertEquals((await store.advance(test))?.state.st, "Working");
      await bd(db, "close", again, "--force");
      assertEquals((await store.advance(test))?.state.st, "AwaitingAcceptance");
      assertEquals(await cli("request", "accept", test, "--by", "orchestrator", "--test"), 0);
      const redone = await store.get(test);
      assertEquals([redone?.state.st, redone?.state.rejections], ["Accepted", 1]);

      const log = new ActionLog(`${stateDir}/actions.jsonl`, () => new Date(0));
      const decided = (await log.events()).filter((e) =>
        e.type === "exec" && e.command.startsWith("request_decided")
      ).map((e) => {
        const x = e as { command: string; ok: boolean; detail?: string };
        return `${x.command.replace(/ (a|bt|t)-?[a-z0-9.]+ /, " <id> ")} ${x.ok}`;
      });
      assertEquals(decided, [
        "request_decided <id> accept by=orchestrator test false",
        "request_decided <id> accept by=baton-rebuild false",
        "request_decided <id> accept by=orchestrator false",
        "request_decided <id> accept by=user-a true",
        "request_decided <id> accept by=user-a false",
        "request_decided <id> reject by=orchestrator test true",
        "request_decided <id> accept by=orchestrator test true",
      ]);
      const last = (await log.events()).filter((e) =>
        e.type === "exec" && e.command.startsWith("request_decided")
      ).at(-1) as { detail?: string };
      assert(/not the user's decision/.test(last.detail ?? ""));
    } finally {
      await db.dispose();
      await Deno.remove(stateDir, { recursive: true });
    }
  },
});
