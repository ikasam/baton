// Review 6 (functional): a write that changes another session's input also reaches the owners of
// the tasks that depend on the written task; a dependent that still waits is not woken.
import { assertEquals } from "./deps.ts";
import { ActionLog } from "../src/log/actions.ts";
import type { SessionRecord } from "../src/log/sessions.ts";
import { INIT, type Status } from "../src/core/task.ts";
import type { DispatchTask, TaskStore, TaskView } from "../src/store/port.ts";
import { type AffectedDeps, notifyAffected } from "../src/dispatch/notify.ts";
import { tempDir } from "./scratch_db.ts";

const rec = (id: string, role = "worker"): SessionRecord => ({
  id,
  runtime: "fake",
  handle: `h-${id}`,
  cwd: "/w",
  env: {},
  model: "m",
  agent_definition: "",
  role,
  state: "waiting",
});

interface T {
  id: string;
  assignee: string;
  status: Status;
  openBlockers: string[];
}

function fixture(log: ActionLog, tasks: T[], dependents: Record<string, [string, string][]>) {
  const notified: string[] = [];
  const records = ["w-a", "w-b", "w-c", "w-d"].map((i) => rec(i));
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const dispatchTask = (t: T): DispatchTask => ({
    id: t.id,
    title: t.id,
    type: "task",
    status: t.status,
    holder: t.assignee ? "worker" : "none",
    assignee: t.assignee,
    labels: [],
    openBlockers: t.openBlockers,
    chain: [],
  });
  const makeStore = (session: string): TaskStore => ({
    listSessionTasks: () =>
      Promise.resolve(
        tasks.filter((t) => t.assignee === session && t.status !== "Closed").map((t): TaskView => ({
          id: t.id,
          title: t.id,
          state: { ...INIT, status: t.status, assignee: "AgentA" },
          openBlockers: t.openBlockers,
        })),
      ),
    getTask: () => Promise.resolve(null),
    apply: () => Promise.resolve({ ok: false, reason: "unused" }),
    getDispatchTask: (id) => Promise.resolve(byId.has(id) ? dispatchTask(byId.get(id)!) : null),
    getDependents: (id) =>
      Promise.resolve(
        byId.has(id)
          ? (dependents[id] ?? []).map(([dep, type]) => ({ id: dep, status: "open", type }))
          : null,
      ),
  });
  const deps: AffectedDeps = {
    runtime: {
      notify: (h) => {
        notified.push(h);
        return Promise.resolve("delivered");
      },
      state: () => Promise.resolve("idle"),
    },
    log,
    newId: (() => {
      let i = 0;
      return () => `n-${++i}`;
    })(),
    clock: () => new Date(Date.UTC(2026, 11, 2, 10)),
    sessions: { list: () => Promise.resolve(records) },
    makeStore,
    readStop: () => Promise.resolve(undefined),
    orchestratorDecision: () => Promise.reject(new Error("no orchestrator here")),
  };
  return { deps, notified };
}

Deno.test("fix39: closing a blocker notifies the dependent's owner once; a waiting dependent is not woken", async () => {
  const dir = await tempDir();
  try {
    const log = new ActionLog(`${dir}/a.jsonl`, () => new Date(Date.UTC(2026, 11, 2, 10)));
    const f = fixture(
      log,
      [
        { id: "t-a", assignee: "w-a", status: "Closed", openBlockers: [] },
        // its only blocker was t-a: now nothing blocks it, so the decision is the unblock RUN
        { id: "t-b", assignee: "w-b", status: "Blocked", openBlockers: [] },
        // still blocked by another open task: the decision stays WAIT
        { id: "t-c", assignee: "w-c", status: "Blocked", openBlockers: ["t-z"] },
        // a parent-child link is not a blocker: this owner is not looked up
        { id: "t-d", assignee: "w-d", status: "Hooked", openBlockers: [] },
      ],
      { "t-a": [["t-b", "blocks"], ["t-c", "blocks"], ["t-d", "parent-child"]] },
    );
    const res = await notifyAffected(f.deps, "t-a", "w-a");
    assertEquals(f.notified, ["h-w-b"], "only the dependent whose decision became actionable");
    assertEquals(res.map((r) => [r.session, r.outcome]), [["w-b", "notified"], [
      "w-c",
      "skipped",
    ]]);
    // the same write again: the same decision is not notified twice
    const again = await notifyAffected(f.deps, "t-a", "w-a");
    assertEquals(f.notified, ["h-w-b"]);
    assertEquals(again.find((r) => r.session === "w-b")?.outcome, "already_notified");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("fix39: the owner of the written task is notified too, and a failing dependents read is survived", async () => {
  const dir = await tempDir();
  try {
    const log = new ActionLog(`${dir}/a.jsonl`, () => new Date(Date.UTC(2026, 11, 2, 10)));
    const f = fixture(
      log,
      [{ id: "t-a", assignee: "w-b", status: "Hooked", openBlockers: [] }],
      {},
    );
    // acting as w-a on a task held by w-b (a handoff or a reply): w-b is told
    const res = await notifyAffected(f.deps, "t-a", "w-a");
    assertEquals(res.map((r) => [r.session, r.outcome]), [["w-b", "notified"]]);
    const deps2: AffectedDeps = {
      ...f.deps,
      makeStore: (s) => ({
        ...f.deps.makeStore(s),
        getDependents: () => Promise.reject(new Error("bd down")),
      }),
    };
    const res2 = await notifyAffected(deps2, "t-a", "w-a");
    assertEquals(res2.map((r) => r.outcome), ["already_notified"]);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
