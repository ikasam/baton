import { assertEquals } from "./deps.ts";
import { acceptsResult } from "../src/core/actions.ts";
import { decide, decideOrchestrator, type TaskView, type WorkerView } from "../src/core/decide.ts";
import { gateInput } from "../src/dispatch/view.ts";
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
  {
    name: "no tasks -> ROLLOVER reason 1 (nothing held)",
    view: view([]),
    want: {
      kind: "ROLLOVER",
      reason: 1,
      commands: ["baton worker rollover --session w1 --reason 1"],
    },
  },
  {
    name: "only closed -> ROLLOVER reason 1 (nothing held)",
    view: view([task("t-1", "Closed")]),
    want: { kind: "ROLLOVER", reason: 1 },
  },
  {
    name: "only a parked wake_to task (defer cleared the assignee) -> WAIT, not ROLLOVER",
    view: view([task("t-1", "Deferred", { assignee: "NoOne", wake_to: "AgentA", snoozed: true })]),
    want: { kind: "WAIT", source: "none" },
  },
  {
    name: "a parked Blocked / Open wake_to task is never a CAN action (no unblock RUN) -> WAIT",
    view: view([
      task("t-1", "Blocked", { assignee: "NoOne", wake_to: "AgentA" }),
      task("t-2", "Open", { wake_to: "AgentA" }),
    ]),
    want: { kind: "WAIT", source: "none" },
  },
  {
    name: "a parked task and near evidence -> ROLLOVER reason 2; a CAN task still beats it",
    view: view([task("t-1", "Deferred", { assignee: "NoOne", wake_to: "AgentA", snoozed: true })], {
      context: "near",
    }),
    want: { kind: "ROLLOVER", reason: 2 },
  },
  {
    name: "a parked task beside a hooked one -> the hooked one is the CAN action",
    view: view([
      task("t-1", "Deferred", { assignee: "NoOne", wake_to: "AgentA", snoozed: true }),
      task("t-2", "Hooked"),
    ]),
    want: { kind: "RUN", task: "t-2" },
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

Deno.test("orchestrator order: RECEIVE > stop > RULE_REVIEW > ASK > DISPATCH > WAIT (gate named)", () => {
  const receive = { session: "o1", turns: [], referenced: new Set<string>() };
  const turn = { id: "t1", session: "o1", at: "2026-01-01T00:00:00Z" };
  const all = {
    receive,
    review: { gate: "g-1" },
    ask: { turn: "t0" },
    openGate: "g-2",
  };
  const kind = (v: Parameters<typeof decideOrchestrator>[0]) => decideOrchestrator(v).kind;
  assertEquals(
    kind({ ...all, receive: { ...receive, turns: [turn] }, lifecycleStop: "away" }),
    "RECEIVE",
  );
  assertEquals(kind({ ...all, lifecycleStop: "away" }), "STOP");
  const rr = decideOrchestrator(all);
  assertEquals(rr.kind === "RULE_REVIEW" && rr.target, "g-1");
  assertEquals(rr.accepts, ["rule", "no_rule"]);
  const ask = decideOrchestrator({ receive, ask: all.ask, openGate: "g-2" });
  assertEquals(ask.kind === "ASK" && ask.target, "t0");
  assertEquals(ask.accepts, ["filled"]);
  const w = decideOrchestrator({ receive, openGate: "g-2" });
  assertEquals(w.kind === "WAIT" && w.source, "gate:g-2");
  assertEquals(decideOrchestrator({ receive }).kind === "WAIT", true);
});

Deno.test("gateInput: absent without gate state; changes when a gate opens or closes or a review is due", () => {
  assertEquals(gateInput({ review: [], ask: null }), undefined);
  assertEquals(gateInput({ open: [], review: [], ask: null }), undefined);
  const open = JSON.stringify(gateInput({ open: ["g-1"], review: [], ask: null }));
  const closed = JSON.stringify(gateInput({ open: [], review: ["gate:g-1"], ask: null }));
  const down = JSON.stringify(gateInput({ open: null, review: [], ask: null }));
  assertEquals(new Set([open, closed, down]).size, 3);
  assertEquals(
    JSON.stringify(gateInput({ open: ["b", "a"], review: [], ask: null })),
    JSON.stringify(gateInput({ open: ["a", "b"], review: [], ask: null })),
  );
});
