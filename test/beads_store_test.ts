// Store wrapper against a scratch beads DB (spec §4). Skips with a message
// when bd or a scratch root is not available.
import { assert, assertEquals, assertRejects, assertThrows } from "./deps.ts";
import { bdEnv, BeadsStore, defaultRunner } from "../src/store/beads.ts";
import { InvariantError } from "../src/store/port.ts";
import { bd, createIssue, scratchDb, scratchSkipReason } from "./scratch_db.ts";

const skip = await scratchSkipReason();
if (skip) console.log(`beads store tests skipped: ${skip}`);

Deno.test("BeadsStore refuses to construct without an explicit absolute dir", () => {
  assertThrows(() => new BeadsStore({ beadsDir: "", session: "w1" }));
  assertThrows(() => new BeadsStore({ beadsDir: "relative/.beads", session: "w1" }));
  assertThrows(() => new BeadsStore({ beadsDir: "/abs/.beads", session: "" }));
});

Deno.test("child bd env is a clean allowlist: other BEADS_*/BD_* of the parent are dropped", () => {
  const parent: Record<string, string> = {
    PATH: "/bin",
    HOME: "/h",
    BEADS_DIR: "/parent/.beads",
    BEADS_DB: "/parent/db",
    BEADS_ACTOR: "someone",
    BD_HOST: "prod",
    BEADS_DOLT_SERVER_HOST: "prod",
    AWS_SECRET_ACCESS_KEY: "x",
  };
  const env = bdEnv("/mine/.beads", "w1", (n) => parent[n]);
  assertEquals(env, { PATH: "/bin", HOME: "/h", BEADS_DIR: "/mine/.beads", BEADS_ACTOR: "w1" });
  assertEquals(bdEnv("/mine/.beads", undefined, (n) => parent[n]), {
    PATH: "/bin",
    HOME: "/h",
    BEADS_DIR: "/mine/.beads",
  });
});

Deno.test("listSessionTasks also returns the tasks parked for the session (wake_to = it, no assignee), not closed ones or another session's", async () => {
  const issue = (id: string, status: string, assignee: string, wake?: string) => ({
    id,
    title: id,
    status,
    assignee,
    issue_type: "task",
    metadata: wake ? { status_wake_to: wake } : {},
    dependencies: [],
  });
  const all = [
    issue("t-held", "hooked", "w1"),
    issue("t-parked", "deferred", "", "w1"),
    issue("t-epic", "open", "", "w1"),
    issue("t-closed", "closed", "", "w1"),
    issue("t-other", "deferred", "", "w2"),
  ];
  const calls: string[][] = [];
  const store = new BeadsStore({
    beadsDir: "/abs/.beads",
    session: "w1",
    runner: (args) => {
      calls.push(args);
      const ok = (v: unknown) =>
        Promise.resolve({ code: 0, stdout: JSON.stringify(v), stderr: "" });
      if (args[0] === "list") {
        return ok(
          args.includes("--assignee")
            ? [{ id: "t-held" }]
            : [{ id: "t-parked" }, { id: "t-epic" }, { id: "t-closed" }, { id: "t-other" }],
        );
      }
      return ok(all.filter((i) => args.includes(i.id)));
    },
  });
  const tasks = await store.listSessionTasks();
  assertEquals(tasks.map((t) => [t.id, t.state.status, t.state.assignee, t.state.wake_to]), [
    ["t-held", "Hooked", "AgentA", "NoOne"],
    ["t-parked", "Deferred", "NoOne", "AgentA"],
    ["t-epic", "Open", "NoOne", "AgentA"],
  ]);
  assert(
    calls.some((a) =>
      a[0] === "list" && a.includes("--metadata-field") && a.includes("status_wake_to=w1")
    ),
  );
});

Deno.test({
  name: "a block that stopped before adding the dependency is completed by a retry",
  ignore: !!skip,
  fn: async () => {
    const db = await scratchDb();
    assert(typeof db !== "string");
    try {
      const store = new BeadsStore({ beadsDir: db.beadsDir, session: "w1" });
      const t = await createIssue(db, "task");
      const blocker = await createIssue(db, "blocker");
      await bd(db, "update", t, "-s", "hooked", "-a", "w1");
      assert((await store.apply(t, { name: "start", params: { actor: "AgentA" } })).ok);
      // the first half of block (the guarded status write), then a crash before `dep add`
      await bd(db, "update", t, "-s", "blocked");
      assertEquals((await store.getTask(t))?.openBlockers, []);
      const r = await store.apply(t, { name: "block", params: { actor: "AgentA" } }, { blocker });
      assert(r.ok, r.ok ? "" : r.reason);
      const v = await store.getTask(t);
      assertEquals([v?.state.status, v?.openBlockers], ["Blocked", [blocker]]);
    } finally {
      await db.dispose();
    }
  },
});

Deno.test({
  name: "hooked -> in_progress -> blocked -> in_progress -> closed through the store",
  ignore: !!skip,
  fn: async () => {
    const db = await scratchDb();
    assert(typeof db !== "string");
    try {
      const store = new BeadsStore({ beadsDir: db.beadsDir, session: "w1" });
      const t = await createIssue(db, "task");
      const blocker = await createIssue(db, "blocker");
      await bd(db, "update", t, "-s", "hooked", "-a", "w1");

      const tasks = await store.listSessionTasks();
      assertEquals(tasks.map((x) => [x.id, x.state.status]), [[t, "Hooked"]]);

      // a worker cannot close work it never started
      let r = await store.apply(t, {
        name: "close",
        params: { actor: "AgentA", holder_gone: false, recheck: false },
      });
      assert(!r.ok);

      r = await store.apply(t, { name: "start", params: { actor: "AgentA" } });
      assert(r.ok);
      assertEquals([r.view.state.status, r.view.state.started], ["InProgress", true]);

      r = await store.apply(t, { name: "block", params: { actor: "AgentA" } }, { blocker });
      assert(r.ok);
      assertEquals([r.view.state.status, r.view.openBlockers], ["Blocked", [blocker]]);

      r = await store.apply(t, { name: "unblock", params: { actor: "AgentA" } });
      assert(!r.ok, "unblock must be refused while the blocker is open");

      await bd(db, "update", blocker, "-s", "closed");
      r = await store.apply(t, { name: "unblock", params: { actor: "AgentA" } });
      assert(r.ok);
      assertEquals(r.view.state.status, "InProgress"); // started stays true across the block

      r = await store.apply(t, {
        name: "close",
        params: { actor: "AgentA", holder_gone: false, recheck: false },
      });
      assert(r.ok);
      assertEquals(r.view.state.status, "Closed");
      assertEquals(await store.listSessionTasks(), []);
      assertEquals(await store.getTask("t-nope"), null);
    } finally {
      await db.dispose();
    }
  },
});

Deno.test({
  name: "a concurrent change makes the guarded write stale and writes nothing",
  ignore: !!skip,
  fn: async () => {
    const db = await scratchDb();
    assert(typeof db !== "string");
    try {
      const t = await createIssue(db, "task");
      await bd(db, "update", t, "-s", "hooked", "-a", "w1");
      let raced = false;
      const store = new BeadsStore({
        beadsDir: db.beadsDir,
        session: "w1",
        runner: async (args, dir) => {
          if (args[0] === "update" && !raced) {
            raced = true;
            await defaultRunner(["update", t, "-a", "w2"], dir); // another actor wins the race
          }
          return defaultRunner(args, dir);
        },
      });
      const r = await store.apply(t, { name: "start", params: { actor: "AgentA" } });
      assert(!r.ok && r.stale);
      const after = await store.getTask(t);
      assertEquals(after?.state.status, "Hooked"); // untouched
    } finally {
      await db.dispose();
    }
  },
});

Deno.test({
  name: "a write that leaves the model state wrong fails closed",
  ignore: !!skip,
  fn: async () => {
    const db = await scratchDb();
    assert(typeof db !== "string");
    try {
      const t = await createIssue(db, "task");
      await bd(db, "update", t, "-s", "hooked", "-a", "w1");
      const store = new BeadsStore({
        beadsDir: db.beadsDir,
        session: "w1",
        // swallow the metadata part of the write: status moves, `started` does not
        runner: (args, dir) => {
          if (args[0] === "update") {
            const i = args.indexOf("--set-metadata");
            if (i >= 0) args = [...args.slice(0, i), ...args.slice(i + 2)];
          }
          return defaultRunner(args, dir);
        },
      });
      await assertRejects(
        () => store.apply(t, { name: "start", params: { actor: "AgentA" } }),
        InvariantError,
      );
    } finally {
      await db.dispose();
    }
  },
});
