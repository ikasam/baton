// `done` must be recoverable: if the store write happened but `done` was never logged
// (crash), a retry logs the result instead of failing "already closed" forever.
import { assert, assertEquals } from "./deps.ts";
import { type CliContext, run } from "../src/cli/main.ts";
import { ActionLog } from "../src/log/actions.ts";
import { INIT, type TaskState } from "../src/core/task.ts";
import type { ApplyOutcome, TaskStore, TaskView } from "../src/store/port.ts";
import { tempDir } from "./scratch_db.ts";

function fakeStore(
  state: Partial<TaskState>,
  openBlockers: string[],
  applied: string[],
  allBlockers: string[] = openBlockers,
) {
  const view: TaskView = {
    id: "t-1",
    title: "t",
    state: { ...INIT, ...state },
    openBlockers,
    allBlockers,
  };
  const store: TaskStore = {
    listSessionTasks: () => Promise.resolve([view]),
    getTask: () => Promise.resolve(view),
    apply: (_id, action): Promise<ApplyOutcome> => {
      applied.push(action.name);
      // the real store refuses to close an already closed task
      return Promise.resolve({ ok: false, reason: "close: already closed" });
    },
  };
  return store;
}

async function setup(store: TaskStore) {
  const dir = await tempDir();
  let tick = 0;
  const ctx: CliContext = {
    out: () => {},
    err: () => {},
    env: () => undefined,
    clock: () => new Date(Date.UTC(2026, 0, 1, 0, 0, tick++)),
    newId: () => "x",
    makeStore: () => store,
  };
  const log = new ActionLog(`${dir}/actions.jsonl`, ctx.clock);
  await log.issue({
    id: "a-1",
    role: "worker",
    session: "w1",
    kind: "WORK",
    task: "t-1",
    commands: [],
    accepts: ["done", "blocked:<task>", "question"],
    input: {},
  });
  const done = (result: string) =>
    run(["done", "a-1", "--result", result, "--beads-dir", "/x/.beads", "--state-dir", dir], ctx);
  return { dir, log, done };
}

Deno.test("a session name that is not shell-safe is refused (it is printed into commands)", async () => {
  const { dir } = await setup(fakeStore({ status: "Hooked" }, [], []));
  try {
    for (const bad of ["worker one", "a;b", "$(x)", "-x", ""]) {
      const code = await run(["next", "--as", "worker", "--session", bad, "--state-dir", dir], {
        out: () => {},
        err: () => {},
        env: () => undefined,
        clock: () => new Date(0),
        newId: () => "x",
        makeStore: () => fakeStore({}, [], []),
      });
      assertEquals(code, 2, `session ${JSON.stringify(bad)}`);
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a lifecycle stop beats re-printing an open action; the action stays open", async () => {
  const { dir, log } = await setup(fakeStore({ status: "InProgress" }, [], []));
  try {
    await Deno.writeTextFile(`${dir}/lifecycle.json`, '{"kind":"day_end"}');
    const lines: string[] = [];
    const code = await run(
      ["next", "--as", "worker", "--session", "w1", "--beads-dir", "/x/.beads", "--state-dir", dir],
      {
        out: (l) => lines.push(l),
        err: () => {},
        env: () => undefined,
        clock: () => new Date(0),
        newId: () => "stop-1",
        makeStore: () => {
          throw new Error("task store unavailable"); // a stop must not need the store
        },
      },
    );
    assertEquals(code, 0);
    assert(lines[0].startsWith("ACTION STOP"), lines[0]);
    assertEquals((await log.actions()).get("a-1")?.done_at, undefined, "WORK stays open");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("an open WORK whose task was released is superseded, not re-printed forever", async () => {
  // the task is Open and unassigned now (released or taken back by the orchestrator)
  const { dir, log } = await setup(fakeStore({ status: "Open", assignee: "NoOne" }, [], []));
  try {
    const lines: string[] = [];
    const code = await run(
      ["next", "--as", "worker", "--session", "w1", "--beads-dir", "/x/.beads", "--state-dir", dir],
      {
        out: (l) => lines.push(l),
        err: () => {},
        env: () => undefined,
        clock: () => new Date(0),
        newId: () => "n-1",
        makeStore: () => fakeStore({ status: "Open", assignee: "NoOne" }, [], []),
      },
    );
    assertEquals(code, 0);
    assertEquals((await log.actions()).get("a-1")?.result, "superseded");
    assert(!lines[0].startsWith("ACTION WORK"), lines[0]);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("done retry after a crash past the close: logs the result, does not re-apply", async () => {
  const applied: string[] = [];
  const { dir, log, done } = await setup(fakeStore({ status: "Closed" }, [], applied));
  try {
    assertEquals(await done("done"), 0);
    assertEquals(applied, [], "the store must not be written again");
    const a = (await log.actions()).get("a-1")!;
    assertEquals([a.done_at !== undefined, a.result, a.done_by], [true, "done", "agent"]);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("done retry after a crash past the block: logs the result, does not re-apply", async () => {
  const applied: string[] = [];
  const { dir, log, done } = await setup(fakeStore({ status: "Blocked" }, ["t-2"], applied));
  try {
    assertEquals(await done("blocked:t-2"), 0);
    assertEquals(applied, []);
    assertEquals((await log.actions()).get("a-1")?.result, "blocked:t-2");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("done retry after the blocker closed in between: still recovers", async () => {
  const applied: string[] = [];
  const { dir, log, done } = await setup(
    fakeStore({ status: "Blocked" }, [], applied, ["t-2"]),
  );
  try {
    assertEquals(await done("blocked:t-2"), 0);
    assertEquals(applied, []);
    assertEquals((await log.actions()).get("a-1")?.result, "blocked:t-2");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a Blocked task without a dependency on that task is not recovered", async () => {
  const applied: string[] = [];
  const { dir, done } = await setup(fakeStore({ status: "Blocked" }, [], applied, ["t-9"]));
  try {
    assertEquals(await done("blocked:t-2"), 1); // goes to apply, which refuses
    assertEquals(applied, ["block"]);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("done is still refused when the store does not reflect the result", async () => {
  const applied: string[] = [];
  const { dir, log, done } = await setup(fakeStore({ status: "InProgress" }, [], applied));
  try {
    assertEquals(await done("done"), 1);
    assertEquals(applied, ["close"]);
    assert(!(await log.actions()).get("a-1")?.done_at);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
