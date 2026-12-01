import { assertEquals } from "./deps.ts";
import { acceptsResult } from "../src/core/actions.ts";
import { decide, type TaskView, type WorkerView } from "../src/core/decide.ts";
import { INIT, type Status, type TaskState } from "../src/core/task.ts";

function task(
  id: string,
  status: Status,
  over: Partial<TaskState> = {},
  blockers: string[] = [],
): TaskView {
  const started = status === "InProgress";
  return {
    id,
    title: id,
    state: {
      ...INIT,
      status,
      assignee: status === "Open" ? "NoOne" : "AgentA",
      started,
      open_blocker: blockers.length > 0,
      ...over,
    },
    openBlockers: blockers,
  };
}

const view = (tasks: TaskView[], extra: Partial<WorkerView> = {}): WorkerView => ({
  session: "w1",
  tasks,
  ...extra,
});

interface Case {
  name: string;
  view: WorkerView;
  want: Record<string, unknown>;
}

const cases: Case[] = [
  { name: "no tasks -> WAIT none", view: view([]), want: { kind: "WAIT", source: "none" } },
  {
    name: "only closed -> WAIT none",
    view: view([task("t-1", "Closed")]),
    want: { kind: "WAIT", source: "none" },
  },
  {
    name: "hooked, no blocker -> RUN start",
    view: view([task("t-1", "Hooked")]),
    want: { kind: "RUN", task: "t-1", commands: ["baton task start t-1 --session w1"] },
  },
  {
    name: "in_progress -> WORK",
    view: view([task("t-1", "InProgress")]),
    want: { kind: "WORK", task: "t-1", accepts: ["done", "blocked:<task>", "question"] },
  },
  {
    name: "blocked, blocker closed -> RUN unblock",
    view: view([task("t-1", "Blocked")]),
    want: { kind: "RUN", task: "t-1", commands: ["baton task unblock t-1 --session w1"] },
  },
  {
    name: "blocked with open blocker -> WAIT that blocker",
    view: view([task("t-1", "Blocked", {}, ["t-9"])]),
    want: { kind: "WAIT", source: "task:t-9" },
  },
  {
    name: "hooked with open blocker is not startable -> WAIT blocker",
    view: view([task("t-1", "Hooked", {}, ["t-9"])]),
    want: { kind: "WAIT", source: "task:t-9" },
  },
  {
    name: "in_progress wins over hooked and blocked",
    view: view([task("t-1", "Hooked"), task("t-2", "Blocked"), task("t-3", "InProgress")]),
    want: { kind: "WORK", task: "t-3" },
  },
  {
    name: "unblock wins over start",
    view: view([task("t-1", "Hooked"), task("t-2", "Blocked")]),
    want: { kind: "RUN", task: "t-2" },
  },
  {
    name: "ties by id",
    view: view([task("t-2", "Hooked"), task("t-1", "Hooked")]),
    want: { kind: "RUN", task: "t-1" },
  },
  {
    name: "CAN action beats a waiting task",
    view: view([task("t-1", "Blocked", {}, ["t-9"]), task("t-2", "Hooked")]),
    want: { kind: "RUN", task: "t-2" },
  },
  {
    name: "deferred task alone -> WAIT none",
    view: view([task("t-1", "Deferred", { snoozed: true })]),
    want: { kind: "WAIT", source: "none" },
  },
  {
    name: "lifecycle stop comes before any CAN action",
    view: view([task("t-1", "InProgress")], { lifecycleStop: "day_end" }),
    want: { kind: "STOP", reason: "day_end" },
  },
  {
    name: "away stop",
    view: view([], { lifecycleStop: "away" }),
    want: { kind: "STOP", reason: "away" },
  },
];

for (const c of cases) {
  Deno.test(`decide: ${c.name}`, () => {
    const got = decide("worker", c.view) as unknown as Record<string, unknown>;
    for (const [k, v] of Object.entries(c.want)) assertEquals(got[k], v, k);
  });
}

Deno.test("decide is deterministic and does not mutate its view", () => {
  const v = view([task("t-2", "Hooked"), task("t-1", "Blocked")]);
  const before = JSON.stringify(v);
  assertEquals(decide("worker", v), decide("worker", v));
  assertEquals(JSON.stringify(v), before);
});

Deno.test("acceptsResult matches the blocked:<task> pattern only with a task", () => {
  const work = decide("worker", view([task("t-1", "InProgress")]));
  assertEquals(acceptsResult(work, "done"), true);
  assertEquals(acceptsResult(work, "question"), true);
  assertEquals(acceptsResult(work, "blocked:t-9"), true);
  assertEquals(acceptsResult(work, "blocked:"), false);
  assertEquals(acceptsResult(work, "blocked:<task>"), true); // the literal placeholder passes the prefix check; the CLI then rejects the unknown task
  assertEquals(acceptsResult(work, "finished"), false);
});
