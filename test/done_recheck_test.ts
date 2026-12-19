// bt-5vb: a WORK on a user-feedback task is closed with `baton done ... --recheck "<text>"`.
// The fake store runs the real core transition (applyTask), so the user-feedback rule is the real one.
import { assert, assertEquals } from "./deps.ts";
import { type CliContext, run } from "../src/cli/main.ts";
import { ActionLog } from "../src/log/actions.ts";
import { applyTask, INIT, type TaskAction, type TaskState } from "../src/core/task.ts";
import type { ApplyOutcome, TaskStore, TaskView } from "../src/store/port.ts";
import { tempDir } from "./scratch_db.ts";

async function setup(state: Partial<TaskState>) {
  let cur: TaskState = { ...INIT, ...state };
  const applied: TaskAction[] = [];
  const view = (): TaskView => ({
    id: "t-1",
    title: "t",
    state: cur,
    openBlockers: [],
    allBlockers: [],
  });
  const store: TaskStore = {
    listSessionTasks: () => Promise.resolve([view()]),
    getTask: () => Promise.resolve(view()),
    apply: (_id, action): Promise<ApplyOutcome> => {
      applied.push(action);
      const r = applyTask(cur, action);
      if (!r.ok) return Promise.resolve({ ok: false, reason: r.reason });
      cur = r.state;
      return Promise.resolve({ ok: true, view: view() });
    },
  };
  const dir = await tempDir();
  const errs: string[] = [];
  let tick = 0;
  const ctx: CliContext = {
    out: () => {},
    err: (l) => errs.push(l),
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
  const done = (...extra: string[]) =>
    run(
      ["done", "a-1", "--result", "done", ...extra, "--beads-dir", "/x/.beads", "--state-dir", dir],
      ctx,
    );
  return { dir, log, done, errs, applied, status: () => cur.status };
}

Deno.test("user-feedback WORK: done without --recheck is refused and names the option", async () => {
  const t = await setup({
    status: "InProgress",
    assignee: "AgentA",
    started: true,
    user_feedback: true,
  });
  try {
    assertEquals(await t.done(), 1);
    assert(t.errs.some((e) => e.includes("--recheck")), t.errs.join("\n"));
    assertEquals(t.status(), "InProgress");
    assert(!(await t.log.actions()).get("a-1")?.done_at, "the action stays open");
  } finally {
    await Deno.remove(t.dir, { recursive: true });
  }
});

Deno.test("user-feedback WORK: done --recheck closes the task and records the text", async () => {
  const t = await setup({
    status: "InProgress",
    assignee: "AgentA",
    started: true,
    user_feedback: true,
  });
  try {
    assertEquals(await t.done("--recheck", "watch the next day start"), 0);
    assertEquals(t.status(), "Closed");
    assertEquals(t.applied.length, 1);
    assertEquals(t.applied[0].name, "close");
    const exec = (await Deno.readTextFile(`${t.dir}/actions.jsonl`)).split("\n").filter(Boolean)
      .map((l) => JSON.parse(l)).find((e) => e.type === "exec");
    assert(exec?.detail?.includes("watch the next day start"), JSON.stringify(exec));
    assertEquals((await t.log.actions()).get("a-1")?.result, "done");
  } finally {
    await Deno.remove(t.dir, { recursive: true });
  }
});

Deno.test("--recheck on an ordinary task still closes it", async () => {
  const t = await setup({ status: "InProgress", assignee: "AgentA", started: true });
  try {
    assertEquals(await t.done("--recheck", "x"), 0);
    assertEquals(t.status(), "Closed");
  } finally {
    await Deno.remove(t.dir, { recursive: true });
  }
});

Deno.test("an empty --recheck is refused and nothing is written", async () => {
  const t = await setup({
    status: "InProgress",
    assignee: "AgentA",
    started: true,
    user_feedback: true,
  });
  try {
    assertEquals(await t.done("--recheck", "  "), 2);
    assertEquals(t.applied, []);
  } finally {
    await Deno.remove(t.dir, { recursive: true });
  }
});

Deno.test("--recheck is refused for a result other than done", async () => {
  const t = await setup({
    status: "InProgress",
    assignee: "AgentA",
    started: true,
    user_feedback: true,
  });
  try {
    const code = await run(
      [
        "done",
        "a-1",
        "--result",
        "blocked:t-2",
        "--recheck",
        "x",
        "--beads-dir",
        "/x/.beads",
        "--state-dir",
        t.dir,
      ],
      {
        out: () => {},
        err: () => {},
        env: () => undefined,
        clock: () => new Date(0),
        newId: () => "x",
        makeStore: () => {
          throw new Error("no store");
        },
      },
    );
    assertEquals(code, 2);
  } finally {
    await Deno.remove(t.dir, { recursive: true });
  }
});
