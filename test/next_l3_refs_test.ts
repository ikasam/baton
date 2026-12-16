// R15 gap of the pilot acceptance (bt-rcq.22): `next` writes the ids of the user's L3 events on the
// task of the action it issues into that action's `refs`, so "user input never missed" stays
// defined by refs. The user's actors come from `--user-actor`, else `userActors` of
// dispatch-policy.json; with none named nothing is read and nothing is claimed.

import { assert, assertEquals } from "./deps.ts";
import { type CliContext, run } from "../src/cli/main.ts";
import { ActionLog } from "../src/log/actions.ts";
import { INIT } from "../src/core/task.ts";
import type { TaskStore, TaskView } from "../src/store/port.ts";
import type { BdRunner } from "../src/store/beads.ts";
import {
  readPolicyHandledCommands,
  readPolicyUserActors,
  userEventRefsFor,
} from "../src/report/l3_journal.ts";
import { r15UserInputSeen } from "../src/report/metrics.ts";
import { tempDir } from "./scratch_db.ts";

const row = (seq: number, op: string, issue: string, actor: string, ts: string) =>
  JSON.stringify({ seq, ts, op, issue_id: issue, actor, issue: { id: issue } });

const JOURNAL = [
  row(1, "create", "t-1", "orchestrator", "2029-12-30T00:00:00Z"),
  row(2, "comment", "t-1", "user-a", "2029-12-31T00:00:00Z"),
  row(3, "comment", "t-2", "user-a", "2029-12-31T01:00:00Z"),
  row(4, "close", "t-1", "user-a", "2030-02-01T00:00:00Z"), // after the clock: not yet
].join("\n");

function setup(runner: BdRunner | undefined, calls: string[] = []) {
  const view: TaskView = {
    id: "t-1",
    title: "t",
    state: { ...INIT, status: "InProgress" },
    openBlockers: [],
    allBlockers: [],
  };
  const store: TaskStore = {
    listSessionTasks: () => Promise.resolve([view]),
    getTask: () => Promise.resolve(view),
    apply: () => Promise.resolve({ ok: false, reason: "no" }),
  };
  const errs: string[] = [];
  const ctx: CliContext = {
    out: () => {},
    err: (l) => errs.push(l),
    env: () => undefined,
    clock: () => new Date(Date.UTC(2030, 0, 1)),
    newId: () => "a-new",
    makeStore: () => store,
    bdRunner: runner && ((a, d, c) => {
      calls.push(a.join(" "));
      return runner(a, d, c);
    }),
  };
  return { ctx, errs };
}

const journalRunner: BdRunner = () => Promise.resolve({ code: 0, stdout: JOURNAL, stderr: "" });

const next = (ctx: CliContext, dir: string, session: string, ...more: string[]) =>
  run([
    "next",
    "--as",
    "worker",
    "--session",
    session,
    "--beads-dir",
    "/x/.beads",
    "--state-dir",
    dir,
    ...more,
  ], ctx);

const issuedOf = async (dir: string, session: string) => {
  const log = new ActionLog(`${dir}/actions.jsonl`, () => new Date(0));
  return [...(await log.actions()).values()].filter((a) => a.session === session);
};

Deno.test("next: the user's L3 events on the action's task are referenced, others and later ones are not", async () => {
  const dir = await tempDir();
  try {
    const { ctx, errs } = setup(journalRunner);
    assertEquals(await next(ctx, dir, "w1", "--user-actor", "user-a"), 0, errs.join("\n"));
    const [a] = await issuedOf(dir, "w1");
    assertEquals([a.kind, a.task], ["WORK", "t-1"]);
    assertEquals(a.refs, ["journal-2"]);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("next: an event an earlier action already lists is not repeated by a later one", async () => {
  const dir = await tempDir();
  try {
    const log = new ActionLog(`${dir}/actions.jsonl`, () => new Date(0));
    await log.issue({
      id: "a-old",
      role: "worker",
      session: "w2",
      kind: "WORK",
      task: "t-1",
      commands: [],
      accepts: ["done"],
      input: {},
      refs: ["journal-2"],
    });
    const { ctx, errs } = setup(journalRunner);
    assertEquals(await next(ctx, dir, "w1", "--user-actor", "user-a"), 0, errs.join("\n"));
    const [a] = await issuedOf(dir, "w1");
    assertEquals(a.refs, undefined);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("next: with no --user-actor the policy's userActors are used; with none, nothing is read", async () => {
  const dir = await tempDir();
  try {
    await Deno.writeTextFile(`${dir}/dispatch-policy.json`, '{"userActors":["user-a"]}');
    const calls: string[] = [];
    const { ctx, errs } = setup(journalRunner, calls);
    assertEquals(await next(ctx, dir, "w1"), 0, errs.join("\n"));
    assertEquals((await issuedOf(dir, "w1"))[0].refs, ["journal-2"]);
    // (the request link of the task is read too: `show`, bt-rcq.31; the journal once)
    assertEquals(calls.filter((c) => c.startsWith("events")), ["events export"]);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
  const dir2 = await tempDir();
  try {
    const calls: string[] = [];
    const { ctx, errs } = setup(journalRunner, calls);
    assertEquals(await next(ctx, dir2, "w1"), 0, errs.join("\n"));
    assertEquals((await issuedOf(dir2, "w1"))[0].refs, undefined);
    assertEquals(calls.filter((c) => c.startsWith("events")), []);
  } finally {
    await Deno.remove(dir2, { recursive: true });
  }
});

Deno.test("next: an unreadable journal warns and still issues the action, with no refs", async () => {
  const dir = await tempDir();
  try {
    const failing: BdRunner = () => Promise.resolve({ code: 1, stdout: "", stderr: "no journal" });
    const { ctx, errs } = setup(failing);
    assertEquals(await next(ctx, dir, "w1", "--user-actor", "user-a"), 0);
    assert(errs.some((l) => l.includes("L3 events were not read")), errs.join("\n"));
    const [a] = await issuedOf(dir, "w1");
    assertEquals([a.kind, a.refs], ["WORK", undefined]);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("next: an empty --user-actor is a usage error", async () => {
  const dir = await tempDir();
  try {
    const { ctx } = setup(journalRunner);
    assertEquals(await next(ctx, dir, "w1", "--user-actor", ""), 2);
    assertEquals(await next(ctx, dir, "w1", "--user-actor", " user-a"), 2);
    // without a journal to read, naming an actor is an error, not a silent no-op
    const code = await run(
      ["next", "--as", "worker", "--session", "w1", "--state-dir", dir, "--user-actor", "user-a"],
      ctx,
    );
    assertEquals(code, 2);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("next: an actor with no row in the journal yet is no events, and no warning", async () => {
  const dir = await tempDir();
  try {
    const { ctx, errs } = setup(journalRunner);
    assertEquals(await next(ctx, dir, "w1", "--user-actor", "nobody"), 0, errs.join("\n"));
    assertEquals(errs, []);
    assertEquals((await issuedOf(dir, "w1"))[0].refs, undefined);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("R15: an event is checked on the first action for ITS task, not on the owner's next action of another task", () => {
  const at = "2029-12-31T00:00:00Z";
  const other = { session: "w1", issued_at: "2029-12-31T00:01:00Z", refs: [], task: "t-2" };
  const mine = { session: "w1", issued_at: "2029-12-31T00:05:00Z", refs: ["j-1"], task: "t-1" };
  const r = r15UserInputSeen(
    [{ id: "j-1", owner: "w1", at, task: "t-1" }],
    [other, mine],
    { coverageComplete: true },
  );
  assertEquals([r.status, r.referenced], ["pass", ["j-1"]]);
  // a human turn (no task) is still checked against the owner's very next action
  const t = r15UserInputSeen([{ id: "h-1", owner: "w1", at }], [other, mine], {
    coverageComplete: true,
  });
  assertEquals(t.status, "fail");
});

Deno.test("report: with no --user-actor the policy's userActors name the user (the ones next references)", async () => {
  const dir = await tempDir();
  try {
    await Deno.writeTextFile(`${dir}/dispatch-policy.json`, '{"userActors":["user-a"]}');
    const out: string[] = [];
    const { ctx, errs } = setup((a) =>
      Promise.resolve(
        a[0] === "events"
          ? { code: 0, stdout: JOURNAL, stderr: "" }
          : { code: 0, stdout: "[]", stderr: "" },
      )
    );
    ctx.out = (l) => out.push(l);
    ctx.makeStore = () => {
      throw new Error("no store"); // the report reads no tasks here
    };
    const code = await run(["report", "--state-dir", dir, "--beads-dir", "/x/.beads"], ctx);
    assertEquals(code, 0, errs.join("\n"));
    const r3 = (JSON.parse(out[0]).rows as { id: string; evidence?: unknown }[]).find((r) =>
      r.id === "R3"
    )!;
    assert((r3.evidence as { l3Events?: number }).l3Events! > 0);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("R15: an event referenced by the first action of its task is referenced, not unreferenced", async () => {
  const dir = await tempDir();
  try {
    const { ctx } = setup(journalRunner);
    await next(ctx, dir, "w1", "--user-actor", "user-a");
    const [a] = await issuedOf(dir, "w1");
    const r = r15UserInputSeen(
      [{ id: "journal-2", owner: "w1", at: "2029-12-31T00:00:00Z" }],
      [{ session: "w1", issued_at: a.issued_at, refs: a.refs ?? [] }],
      { coverageComplete: true },
    );
    assertEquals([r.status, r.referenced, r.unreferenced], ["pass", ["journal-2"], []]);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("userEventRefsFor: only the task's events up to now, oldest first, minus the listed ones", () => {
  const ev = (id: string, at: string, task: string) => ({ id, at, kind: "comment", task });
  const events = [
    ev("j-3", "2029-01-03T00:00:00Z", "t-1"),
    ev("j-1", "2029-01-01T00:00:00Z", "t-1"),
    ev("j-2", "2029-01-02T00:00:00Z", "t-2"),
    ev("j-4", "2031-01-01T00:00:00Z", "t-1"),
    ev("j-5", "2029-01-05T00:00:00Z", "t-1"),
    ev("j-6", "2030-01-01T00:00:00Z", "t-1"), // the very instant of the action: it waits
  ];
  assertEquals(
    userEventRefsFor(events, "t-1", "2030-01-01T00:00:00Z", new Set(["j-5"])),
    ["j-1", "j-3"],
  );
  // ... and is taken by the next action, the first strictly after it (what report selects)
  assertEquals(
    userEventRefsFor(events, "t-1", "2030-01-01T00:00:01Z", new Set(["j-5", "j-1", "j-3"])),
    ["j-6"],
  );
});

Deno.test("readPolicyUserActors: a list of names, else none", async () => {
  const dir = await tempDir();
  try {
    assertEquals(await readPolicyUserActors(dir), []);
    await Deno.writeTextFile(`${dir}/dispatch-policy.json`, '{"userActors":["a","",3,"b"]}');
    assertEquals(await readPolicyUserActors(dir), ["a", "b"]);
    await Deno.writeTextFile(`${dir}/dispatch-policy.json`, '{"userActors":"a"}');
    assertEquals(await readPolicyUserActors(dir), []);
    await Deno.writeTextFile(`${dir}/dispatch-policy.json`, "not json");
    assertEquals(await readPolicyUserActors(dir), []);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("readPolicyHandledCommands: a list of `/name` commands, else none (bt-rcq.53)", async () => {
  const dir = await tempDir();
  try {
    assertEquals(await readPolicyHandledCommands(dir), []);
    await Deno.writeTextFile(
      `${dir}/dispatch-policy.json`,
      '{"handledCommands":["/herdr-tab-orchestration","x","/a b","",3]}',
    );
    assertEquals(await readPolicyHandledCommands(dir), ["/herdr-tab-orchestration"]);
    await Deno.writeTextFile(`${dir}/dispatch-policy.json`, '{"handledCommands":"/a"}');
    assertEquals(await readPolicyHandledCommands(dir), []);
    await Deno.writeTextFile(`${dir}/dispatch-policy.json`, "not json");
    assertEquals(await readPolicyHandledCommands(dir), []);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
