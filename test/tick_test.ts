import { assert, assertEquals } from "./deps.ts";
import { INIT, type Status } from "../src/core/task.ts";
import type { TaskView } from "../src/core/decide.ts";
import { ActionLog, type DeliveryEvent, type StallEvent } from "../src/log/actions.ts";
import type { SessionRecord } from "../src/log/sessions.ts";
import type { TaskStore } from "../src/store/port.ts";
import { textHash } from "../src/audit/hash.ts";
import { MemoryTickState } from "../src/tick/state.ts";
import {
  commentsKey,
  type Notifier,
  NOTIFY_TEXT,
  type NotifyResult,
  runTick,
  type RuntimeState,
  type TickDeps,
} from "../src/tick/tick.ts";
import { type CliContext, run } from "../src/cli/main.ts";
import { openActionHolds } from "../src/tick/premise.ts";
import { closeStalls, openStallIfNeeded, updateStall } from "../src/tick/stall.ts";
import { tempDir } from "./scratch_db.ts";

const T0 = Date.UTC(2026, 0, 1, 0, 0, 0);

function task(id: string, status: Status): TaskView {
  return {
    id,
    title: id,
    state: { ...INIT, status, assignee: "AgentA", started: status === "InProgress" },
    openBlockers: [],
  };
}

const session = (id: string, over: Partial<SessionRecord> = {}): SessionRecord => ({
  id,
  runtime: "fake",
  handle: `h-${id}`,
  cwd: "/work",
  env: {},
  model: "m",
  agent_definition: "worker",
  role: "worker",
  state: "working",
  ...over,
});

interface Rig {
  deps: TickDeps;
  log: ActionLog;
  calls: string[];
  set: {
    now: number;
    state: RuntimeState;
    notify: NotifyResult;
    tasks: TaskView[];
    activity: string | null;
  };
  clean(): Promise<void>;
}

async function rig(sessions: SessionRecord[] = [session("w1")]): Promise<Rig> {
  const dir = await tempDir();
  const set = {
    now: T0,
    state: "idle" as RuntimeState,
    notify: "delivered" as NotifyResult,
    tasks: [task("t-1", "Hooked")],
    activity: null as string | null,
  };
  const clock = () => new Date(set.now);
  const log = new ActionLog(`${dir}/actions.jsonl`, clock);
  const calls: string[] = [];
  let n = 0;
  const notifier: Notifier = {
    notify: (h) => {
      calls.push(`notify:${h}`);
      return Promise.resolve(set.notify);
    },
    state: (h) => {
      calls.push(`state:${h}`);
      return Promise.resolve(set.state);
    },
  };
  const store: TaskStore = {
    listSessionTasks: () => Promise.resolve(set.tasks),
    getTask: (id) => Promise.resolve(set.tasks.find((t) => t.id === id) ?? null),
    apply: () => Promise.reject(new Error("tick never writes the task store")),
  };
  const deps: TickDeps = {
    clock,
    newId: () => `d-${++n}`,
    sessions: { list: () => Promise.resolve(sessions) },
    makeStore: () => store,
    readStop: () => Promise.resolve(undefined),
    log,
    notifier,
    tickState: new MemoryTickState(),
    activityAfter: () => Promise.resolve(set.activity),
  };
  return { deps, log, calls, set, clean: () => Deno.remove(dir, { recursive: true }) };
}

const deliveries = async (log: ActionLog) =>
  (await log.events()).filter((e): e is DeliveryEvent => e.type === "delivery");
const stalls = async (log: ActionLog) =>
  (await log.events()).filter((e): e is StallEvent => e.type === "stall");

Deno.test("tick notifies an idle session once per pending decision, with a delivery record", async () => {
  const r = await rig();
  try {
    const t1 = await runTick(r.deps);
    assertEquals(t1.notified, ["w1"]);
    const [d] = await deliveries(r.log);
    assertEquals(d.text_hash, await textHash(NOTIFY_TEXT));
    assertEquals(d.channel, "notify");
    assertEquals(d.delivered_at, new Date(T0).toISOString());
    assert(d.input !== undefined);
    // the same pending decision on the next tick: no second notify
    r.set.now += 60_000;
    const t2 = await runTick(r.deps);
    assertEquals(t2.sessions[0].outcome, "already_notified");
    assertEquals(r.calls.filter((c) => c.startsWith("notify")).length, 1);
    assertEquals((await deliveries(r.log)).length, 1);
  } finally {
    await r.clean();
  }
});

Deno.test("a new comment on a held task notifies the idle worker once more (bt-1up)", async () => {
  const r = await rig();
  try {
    r.set.tasks = [{ ...task("t-1", "Hooked"), commentCount: 3 }];
    assertEquals((await runTick(r.deps)).notified, ["w1"]);
    // nothing changed: still one notify
    r.set.now += 60_000;
    assertEquals((await runTick(r.deps)).sessions[0].outcome, "already_notified");
    // a comment arrives on the task: the next tick notifies once, and only once
    r.set.tasks = [{ ...task("t-1", "Hooked"), commentCount: 4 }];
    r.set.now += 60_000;
    assertEquals((await runTick(r.deps)).notified, ["w1"]);
    r.set.now += 60_000;
    assertEquals((await runTick(r.deps)).sessions[0].outcome, "already_notified");
    assertEquals((await deliveries(r.log)).length, 2);
    // the snapshot of the second delivery carries the count (R14 sees the input change)
    const [first, second] = await deliveries(r.log);
    assert(JSON.stringify(first.input) !== JSON.stringify(second.input));
  } finally {
    await r.clean();
  }
});

Deno.test("a store that reports no comment counts keeps its notify keys (bt-1up)", () => {
  assertEquals(commentsKey([task("t-1", "Hooked")]), "");
  // a task nobody commented on keeps its old key (no duplicate notify at upgrade)
  assertEquals(commentsKey([{ ...task("t-1", "Hooked"), commentCount: 0 }]), "");
  assertEquals(
    commentsKey([
      { ...task("t-2", "Hooked"), commentCount: 1 },
      { ...task("t-1", "Hooked"), commentCount: 2 },
    ]),
    "|comments=t-1:2,t-2:1",
  );
});

Deno.test("a comment on another held task does not notify again (bt-1up)", async () => {
  const r = await rig();
  try {
    // the pending decision is RUN t-2; t-1 is another held task
    const two = (other: number) => [
      { ...task("t-1", "Hooked"), commentCount: other },
      { ...task("t-2", "Blocked"), commentCount: 3 },
    ];
    r.set.tasks = two(0);
    const first = await runTick(r.deps);
    assertEquals(first.notified, ["w1"], JSON.stringify(first.sessions));
    r.set.tasks = two(5);
    r.set.now += 60_000;
    const second = await runTick(r.deps);
    assertEquals(second.sessions[0].outcome, "already_notified", JSON.stringify(second.sessions));
    assertEquals((await deliveries(r.log)).length, 1);
  } finally {
    await r.clean();
  }
});

Deno.test("a completed action changes the decision key, so the next decision notifies again", async () => {
  const r = await rig();
  try {
    await runTick(r.deps);
    await r.log.issue({
      id: "a-1",
      role: "worker",
      session: "w1",
      task: "t-1",
      kind: "RUN",
      commands: ["baton task start t-1 --session w1"],
      accepts: ["ok"],
      input: {},
    });
    await r.log.done("a-1", "ok");
    r.set.now += 60_000;
    const t = await runTick(r.deps);
    assertEquals(t.notified, ["w1"]);
    assertEquals((await deliveries(r.log)).length, 2);
  } finally {
    await r.clean();
  }
});

Deno.test("tick never notifies for WAIT (the state is read for L4 only)", async () => {
  const r = await rig();
  try {
    // a held task that waits on another (nothing to do, but something held): WAIT
    r.set.tasks = [{ ...task("t-1", "Blocked"), openBlockers: ["t-9"] }];
    const t = await runTick(r.deps);
    assertEquals(t.sessions[0].outcome, "not_actionable");
    assertEquals(r.calls, ["state:h-w1"]);
  } finally {
    await r.clean();
  }
});

Deno.test("tick never notifies for STOP (a lifecycle stop record)", async () => {
  const r = await rig();
  try {
    r.deps.readStop = () => Promise.resolve("day_end");
    const t = await runTick(r.deps);
    assertEquals(t.sessions[0].decision, "STOP day_end");
    assertEquals(t.notified, []);
    assertEquals(r.calls, ["state:h-w1"]);
  } finally {
    await r.clean();
  }
});

Deno.test("tick notifies only an idle session; busy_timeout leaves no delivery and retries", async () => {
  const r = await rig();
  try {
    for (const s of ["working", "dialog", "starting", "absent", "exited"] as RuntimeState[]) {
      r.set.state = s;
      const t = await runTick(r.deps);
      assertEquals(t.sessions[0].outcome, "not_idle", s);
    }
    assertEquals(r.calls.filter((c) => c.startsWith("notify")).length, 0);
    r.set.state = "idle";
    r.set.notify = "busy_timeout";
    assertEquals((await runTick(r.deps)).sessions[0].outcome, "not_delivered");
    assertEquals((await deliveries(r.log)).length, 0);
    r.set.notify = "delivered";
    assertEquals((await runTick(r.deps)).notified, ["w1"]);
  } finally {
    await r.clean();
  }
});

Deno.test("unknown state: nothing is sent; the third unknown tick in a row marks REPORT needed", async () => {
  const r = await rig();
  try {
    r.set.state = "unknown";
    const a = await runTick(r.deps);
    const b = await runTick(r.deps);
    const c = await runTick(r.deps);
    assertEquals([a.needsReport.length, b.needsReport.length, c.needsReport.length], [0, 0, 1]);
    assertEquals(c.needsReport[0], { session: "w1", reason: "state_unknown", ticks: 3 });
    assertEquals(r.calls.filter((x) => x.startsWith("notify")).length, 0);
    // a known state resets the count
    r.set.state = "working";
    await runTick(r.deps);
    r.set.state = "unknown";
    assertEquals((await runTick(r.deps)).needsReport, []);
  } finally {
    await r.clean();
  }
});

Deno.test("unknown state with Jev on: one jev event per unknown tick, handling otherwise unchanged, no send", async () => {
  const on = await rig();
  const off = await rig();
  try {
    const asked: string[] = [];
    on.deps.jev = {
      config: { on: true, kinds: { screen_state_label: { lower: 0.2, upper: 0.8 } } },
      port: {
        classify: (q) => {
          asked.push(q.kind);
          return Promise.resolve({ score: 0.9 });
        },
      },
    };
    on.set.state = "unknown";
    off.set.state = "unknown";
    const a = [];
    const b = [];
    for (let i = 0; i < 3; i++) {
      a.push(await runTick(on.deps));
      b.push(await runTick(off.deps));
    }
    // the results, the runtime calls (state only: no notify, no send) and the log other than
    // the jev events are identical with Jev on and off
    assertEquals(a, b);
    assertEquals(on.calls, off.calls);
    assert(on.calls.every((x) => x.startsWith("state:")));
    const rest = async (log: ActionLog) => (await log.events()).filter((e) => e.type !== "jev");
    assertEquals(await rest(on.log), await rest(off.log));
    // exactly one event per unknown tick, for the pseudo-kind, record only
    const jev = (await on.log.events()).filter((e) => e.type === "jev");
    assertEquals(jev.length, 3);
    assertEquals(asked, ["screen_state_label", "screen_state_label", "screen_state_label"]);
    assertEquals((await off.log.events()).filter((e) => e.type === "jev").length, 0);
    // a label of `yes` did not make the session notifiable
    assertEquals(a[2].needsReport.length, 1);
  } finally {
    await on.clean();
    await off.clean();
  }
});

Deno.test("unknown state with Jev off, unavailable or throwing: no event beyond the record, no failure", async () => {
  const r = await rig();
  try {
    r.set.state = "unknown";
    r.deps.jev = {
      config: { on: false, kinds: {} },
      port: { classify: () => Promise.reject(new Error("must not be called")) },
    };
    const t = await runTick(r.deps);
    assertEquals(t.sessions[0].outcome, "state_unknown");
    assertEquals((await r.log.events()).filter((e) => e.type === "jev").length, 0);
    r.deps.jev = {
      config: { on: true, kinds: { screen_state_label: { lower: 0.2, upper: 0.8 } } },
      port: { classify: () => Promise.reject(new Error("down")) },
    };
    const t2 = await runTick(r.deps);
    assertEquals(t2.sessions[0].outcome, "state_unknown");
    assertEquals(r.calls.filter((x) => x.startsWith("notify")).length, 0);
  } finally {
    await r.clean();
  }
});

Deno.test("stopped, retired and non-worker sessions are skipped", async () => {
  const r = await rig([
    session("w1", { state: "stopped" }),
    session("w2", { state: "retired" }),
    session("o1", { role: "orchestrator" }),
  ]);
  try {
    const t = await runTick(r.deps);
    assertEquals(t.sessions, []);
    // only the orchestrator's state is read (L4); a gone session is recorded as not read
    assertEquals(r.calls, ["state:h-o1"]);
  } finally {
    await r.clean();
  }
});

Deno.test("stall: origin is the first CAN instant, kept once, closed at the action's started_at", async () => {
  const r = await rig();
  try {
    await runTick(r.deps);
    r.set.now = T0 + 60_000;
    const t2 = await runTick(r.deps);
    assertEquals(t2.stallsOpened, [], "an open stall is not opened again");
    const [open] = await stalls(r.log);
    assertEquals([open.phase, open.since], ["open", new Date(T0).toISOString()]);

    // the agent runs `next` (issue), then its first transcript event follows
    r.set.now = T0 + 120_000;
    await r.log.issue({
      id: "a-1",
      role: "worker",
      session: "w1",
      task: "t-1",
      kind: "RUN",
      commands: ["baton task start t-1 --session w1"],
      accepts: ["ok"],
      input: {},
    });
    r.set.activity = new Date(T0 + 150_000).toISOString();
    r.set.now = T0 + 300_000;
    const t3 = await runTick(r.deps);
    assertEquals(t3.stallsClosed, ["w1"]);
    assertEquals(t3.stallsOpened, [], "the open action is now executing");
    const all = await stalls(r.log);
    assertEquals(all.length, 2);
    assertEquals(all[1].phase, "close");
    assertEquals(all[1].started_at, new Date(T0 + 150_000).toISOString());
    assertEquals(all[1].since, new Date(T0).toISOString());
    assertEquals(all[1].action, "a-1");
  } finally {
    await r.clean();
  }
});

Deno.test("stall: no stall for WAIT; an unresolved one clears when the CAN action goes away", async () => {
  const r = await rig();
  try {
    r.set.tasks = [];
    assertEquals((await runTick(r.deps)).stallsOpened, []);
    r.set.tasks = [task("t-1", "Hooked")];
    assertEquals((await runTick(r.deps)).stallsOpened, ["w1"]);
    r.set.tasks = [];
    r.set.now += 60_000;
    assertEquals((await runTick(r.deps)).stallsClosed, ["w1"]);
    const last = (await stalls(r.log)).at(-1)!;
    assertEquals([last.phase, last.resolved], ["close", "cleared"]);
  } finally {
    await r.clean();
  }
});

Deno.test("stall: a lifecycle stop closes a stall that an unstarted issued action left open (no false R6 age)", async () => {
  const r = await rig();
  try {
    await runTick(r.deps); // CAN action pending: stall opens at T0
    r.set.now = T0 + 60_000;
    await r.log.issue({
      id: "a-1",
      role: "worker",
      session: "w1",
      task: "t-1",
      kind: "RUN",
      commands: ["baton task start t-1 --session w1"],
      accepts: ["ok"],
      input: {},
    });
    r.set.activity = null; // the action never started
    r.set.now = T0 + 120_000;
    r.deps.readStop = () => Promise.resolve("day_end");
    const t = await runTick(r.deps);
    assertEquals(t.sessions[0].decision, "STOP day_end");
    assertEquals(t.stallsClosed, ["w1"]);
    const last = (await stalls(r.log)).at(-1)!;
    assertEquals([last.phase, last.resolved, last.started_at], ["close", "cleared", undefined]);
    // hours later the stall is not open any more, so nothing ages into a 60-minute failure
    r.set.now = T0 + 5 * 3_600_000;
    assertEquals((await runTick(r.deps)).stallsClosed, []);
    assertEquals((await stalls(r.log)).length, 2);
  } finally {
    await r.clean();
  }
});

Deno.test("stall: an earlier action that never started does not mask a later one that did", async () => {
  const r = await rig();
  try {
    await runTick(r.deps); // CAN action pending: stall opens at T0
    const run = (id: string) =>
      r.log.issue({
        id,
        role: "worker",
        session: "w1",
        task: "t-1",
        kind: "RUN",
        commands: ["baton task start t-1 --session w1"],
        accepts: ["ok"],
        input: {},
      });
    r.set.now = T0 + 60_000;
    await run("a-1");
    r.set.now = T0 + 70_000;
    await r.log.done("a-1", "failed"); // never started
    r.set.now = T0 + 120_000;
    await run("a-2");
    r.set.now = T0 + 130_000;
    await r.log.started("a-2"); // explicit started_at
    r.set.activity = null; // no transcript evidence for a-1
    r.set.now = T0 + 5 * 3_600_000;
    const t = await runTick(r.deps);
    assertEquals(t.stallsClosed, ["w1"]);
    const last = (await stalls(r.log)).at(-1)!;
    assertEquals(
      [last.phase, last.resolved, last.action, last.started_at],
      ["close", "started", "a-2", new Date(T0 + 130_000).toISOString()],
    );
    // closed once: later ticks neither close nor age it
    r.set.now = T0 + 6 * 3_600_000;
    assertEquals((await runTick(r.deps)).stallsClosed, []);
    assertEquals((await stalls(r.log)).length, 2);
  } finally {
    await r.clean();
  }
});

const issueWork = (log: ActionLog, id = "a-1") =>
  log.issue({
    id,
    role: "worker",
    session: "w1",
    task: "t-1",
    kind: "WORK",
    commands: [],
    accepts: ["done", "blocked:<task>"],
    input: {},
  });

Deno.test("tick: a stale open WORK (task no longer this session's, in progress) is not a decision: no notify, no stall", async () => {
  const r = await rig();
  try {
    await issueWork(r.log);
    // the task was blocked elsewhere meanwhile; nothing else to do: decide() says WAIT
    r.set.tasks = [{ ...task("t-1", "Blocked"), openBlockers: ["t-9"] }];
    const t = await runTick(r.deps);
    assertEquals(t.sessions[0].outcome, "not_actionable");
    assertEquals(t.notified, []);
    assertEquals(t.stallsOpened, []);
    assertEquals(r.calls, ["state:h-w1"], "the state is read for L4 only: no notify");
    assertEquals((await stalls(r.log)).length, 0);
    // the task is gone altogether: nothing held is a ROLLOVER (not a CAN action: no stall opens)
    r.set.tasks = [];
    const t2 = await runTick(r.deps);
    assertEquals([t2.notified, t2.stallsOpened], [["w1"], []]);
    // tick itself never closes the WORK: that is `next`'s job
    assertEquals((await r.log.openAction("w1"))?.id, "a-1");
  } finally {
    await r.clean();
  }
});

Deno.test("openActionHolds: only a WORK is checked, and it holds only on this session's InProgress task", async () => {
  const store = (t: TaskView | null): () => TaskStore => () => ({
    listSessionTasks: () => Promise.resolve([]),
    getTask: () => Promise.resolve(t),
    apply: () => Promise.reject(new Error("unused")),
  });
  const work = { kind: "WORK" as const, task: "t-1" };
  const mine = { ...task("t-1", "InProgress") };
  const other = {
    ...mine,
    state: { ...INIT, status: "InProgress" as Status, assignee: "AgentB" as const, started: true },
  };
  assertEquals(await openActionHolds(work, store(mine)), true);
  assertEquals(await openActionHolds(work, store(other)), false, "taken by another worker");
  assertEquals(await openActionHolds(work, store(task("t-1", "Blocked"))), false);
  assertEquals(await openActionHolds(work, store(task("t-1", "Closed"))), false);
  assertEquals(await openActionHolds(work, store(null)), false, "task gone");
  assertEquals(await openActionHolds({ kind: "WORK" }, store(mine)), false, "no task");
  // other kinds never touch the store
  const boom = () => {
    throw new Error("store must not be built");
  };
  assertEquals(await openActionHolds({ kind: "RUN", task: "t-1" }, boom), true);
});

Deno.test("tick: a stale open WORK gives way to what decide() says now (and only that is notified)", async () => {
  const r = await rig();
  try {
    await issueWork(r.log);
    r.set.tasks = [task("t-1", "Hooked")]; // not started: next would supersede and print RUN
    const t = await runTick(r.deps);
    assertEquals(t.sessions[0].decision?.startsWith("RUN"), true, t.sessions[0].decision);
    assertEquals(t.notified, ["w1"]);
  } finally {
    await r.clean();
  }
});

Deno.test("tick: an open WORK whose premise holds is the pending decision, notified once, stall from its issue", async () => {
  const r = await rig();
  try {
    r.set.now = T0 - 30_000;
    await issueWork(r.log);
    r.set.now = T0;
    r.set.tasks = [task("t-1", "InProgress")];
    const t = await runTick(r.deps);
    assertEquals([t.sessions[0].decision, t.notified, t.stallsOpened], ["WORK t-1", ["w1"], [
      "w1",
    ]]);
    assertEquals((await stalls(r.log))[0].since, new Date(T0 - 30_000).toISOString());
  } finally {
    await r.clean();
  }
});

Deno.test("notify retry: repeated after the window while unanswered, capped, never once the action started", async () => {
  const r = await rig();
  try {
    r.deps.notifyRetryMs = 10 * 60_000;
    r.deps.maxNotifyRetries = 2;
    assertEquals((await runTick(r.deps)).notified, ["w1"]);
    r.set.now = T0 + 9 * 60_000;
    assertEquals((await runTick(r.deps)).sessions[0].outcome, "already_notified");
    r.set.now = T0 + 10 * 60_000;
    const t = await runTick(r.deps);
    assertEquals([t.sessions[0].outcome, t.sessions[0].detail], ["notified", "retry 1"]);
    // the window restarts at the retry
    r.set.now = T0 + 15 * 60_000;
    assertEquals((await runTick(r.deps)).sessions[0].outcome, "already_notified");
    r.set.now = T0 + 20 * 60_000;
    assertEquals((await runTick(r.deps)).sessions[0].detail, "retry 2");
    // cap: two repeats, then no more
    r.set.now = T0 + 40 * 60_000;
    assertEquals((await runTick(r.deps)).sessions[0].outcome, "already_notified");
    assertEquals((await deliveries(r.log)).length, 3);
  } finally {
    await r.clean();
  }
});

Deno.test("notify retry: not repeated when the notify led to a started action", async () => {
  const r = await rig();
  try {
    await runTick(r.deps);
    r.set.now = T0 + 60_000;
    await r.log.issue({
      id: "a-1",
      role: "worker",
      session: "w1",
      task: "t-1",
      kind: "RUN",
      commands: ["baton task start t-1 --session w1"],
      accepts: ["ok"],
      input: {},
    });
    r.set.activity = new Date(T0 + 90_000).toISOString();
    r.set.now = T0 + 30 * 60_000;
    const t = await runTick(r.deps);
    assertEquals(t.stallsClosed, ["w1"]);
    assertEquals(t.notified, []);
    assertEquals((await deliveries(r.log)).length, 1);
  } finally {
    await r.clean();
  }
});

Deno.test("stall: a start inferred from transcript activity is remembered by the closure (no reopen, no retry)", async () => {
  const r = await rig();
  try {
    r.deps.notifyRetryMs = 10 * 60_000;
    await runTick(r.deps); // notify + stall open
    r.set.now = T0 + 60_000;
    await r.log.issue({
      id: "a-1",
      role: "worker",
      session: "w1",
      task: "t-1",
      kind: "RUN",
      commands: ["baton task start t-1 --session w1"],
      accepts: ["ok"],
      input: {},
    });
    r.set.activity = new Date(T0 + 90_000).toISOString();
    r.set.now = T0 + 2 * 60_000;
    const t1 = await runTick(r.deps);
    assertEquals(t1.stallsClosed, ["w1"]);
    // Later ticks: the activity is no longer found (shortened or rotated transcript), the action
    // still has no started event, and the retry window has passed.
    r.set.activity = null;
    for (const min of [5, 30, 60]) {
      r.set.now = T0 + min * 60_000;
      const t = await runTick(r.deps);
      assertEquals([t.stallsOpened, t.stallsClosed, t.notified], [[], [], []], `minute ${min}`);
    }
    const all = await stalls(r.log);
    assertEquals(all.map((s) => s.phase), ["open", "close"]);
    assertEquals((await deliveries(r.log)).length, 1);
  } finally {
    await r.clean();
  }
});

// ---- `baton next`: same premise check, and it records stalls too -------------------

function cliRig(tasks: () => TaskView[]) {
  const dirP = tempDir();
  let n = 0;
  let now = T0;
  const ctxFor = (): CliContext => ({
    out: () => {},
    err: () => {},
    env: () => undefined,
    clock: () => new Date(now),
    newId: () => `n-${++n}`,
    makeStore: () => ({
      listSessionTasks: () => Promise.resolve(tasks()),
      getTask: (id) => Promise.resolve(tasks().find((t) => t.id === id) ?? null),
      apply: () => Promise.reject(new Error("unused")),
    }),
  });
  return {
    dirP,
    tick: (ms: number) => now += ms,
    next: async (dir: string) =>
      await run(
        [
          "next",
          "--as",
          "worker",
          "--session",
          "w1",
          "--beads-dir",
          "/x/.beads",
          "--state-dir",
          dir,
        ],
        ctxFor(),
      ),
  };
}

Deno.test("next: a stale WORK is superseded (the shared premise check), and next records stalls", async () => {
  let tasks: TaskView[] = [task("t-1", "Hooked")];
  const c = cliRig(() => tasks);
  const dir = await c.dirP;
  try {
    const log = new ActionLog(`${dir}/actions.jsonl`, () => new Date(T0));
    // 1. first call: a CAN action (RUN) is issued and a stall opens at its issue, with no tick
    assertEquals(await c.next(dir), 0);
    let st = (await log.events()).filter((e): e is StallEvent => e.type === "stall");
    assertEquals(st.map((s) => s.phase), ["open"]);
    assertEquals(st[0].since, new Date(T0).toISOString());
    // 2. the agent started it (started_at logged); the next call closes the stall as started
    c.tick(120_000);
    const first = [...(await log.actions()).values()][0];
    await log.started(first.id);
    await log.done(first.id, "ok");
    tasks = [task("t-1", "InProgress")];
    assertEquals(await c.next(dir), 0); // issues WORK
    st = (await log.events()).filter((e): e is StallEvent => e.type === "stall");
    assertEquals(st.map((s) => `${s.phase}:${s.resolved ?? ""}`), [
      "open:",
      "close:started",
      "open:",
    ]);
    assertEquals(st[1].action, first.id);
    // 3. the task is taken away: the open WORK is superseded, nothing is wedged
    c.tick(60_000);
    tasks = [];
    assertEquals(await c.next(dir), 0);
    const acts = [...(await log.actions()).values()];
    const work = acts.find((a) => a.kind === "WORK")!;
    assertEquals(work.result, "superseded");
    assertEquals(acts.at(-1)!.kind, "ROLLOVER"); // nothing held now
    st = (await log.events()).filter((e): e is StallEvent => e.type === "stall");
    assertEquals(
      st.at(-1)!.resolved,
      "cleared",
      "the non-CAN decision cleared the stall of the stale WORK",
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a failing audit is reported in the result and does not stop the tick", async () => {
  const r = await rig();
  try {
    r.deps.audit = () => Promise.reject(new Error("boom"));
    const t = await runTick(r.deps);
    assertEquals(t.audit, { error: "boom" });
    assertEquals(t.notified, ["w1"]);
  } finally {
    await r.clean();
  }
});

Deno.test("started: a WORK has no command of its own, so tick appends its `started` line from the first L2 event, once, with or without a stall", async () => {
  for (const withStall of [true, false]) {
    const r = await rig();
    try {
      r.set.tasks = [task("t-1", "InProgress")];
      r.set.now = T0 - 30_000;
      await issueWork(r.log);
      r.set.now = T0;
      if (withStall) await runTick(r.deps); // no activity yet: a stall opens
      const at = new Date(T0 + 45_000).toISOString();
      r.set.activity = at;
      r.set.now = T0 + 60_000;
      await runTick(r.deps);
      r.set.now = T0 + 120_000;
      await runTick(r.deps);
      const starts = (await r.log.events()).filter((e) => e.type === "started");
      assertEquals(starts.length, 1, `withStall=${withStall}`);
      assertEquals(starts[0].type === "started" && starts[0].started_at, at);
      assertEquals((await r.log.actions()).get("a-1")?.started_at, at);
    } finally {
      await r.clean();
    }
  }
  // no start evidenced: no `started` line (an issued-only action stays issued-only)
  const r = await rig();
  try {
    r.set.tasks = [task("t-1", "InProgress")];
    await issueWork(r.log);
    await runTick(r.deps);
    assertEquals((await r.log.events()).filter((e) => e.type === "started").length, 0);
  } finally {
    await r.clean();
  }
});

Deno.test("started: only a WORK gets an inferred line; a later activity after done_at is not its start", async () => {
  // a RUN with its own command keeps its started_at for the command (notify's `answered` reads it)
  const r = await rig();
  try {
    await r.log.issue({
      id: "a-run",
      role: "worker",
      session: "w1",
      task: "t-1",
      kind: "RUN",
      commands: ["baton task start t-1 --session w1"],
      accepts: ["ok"],
      input: {},
    });
    r.set.activity = new Date(T0 + 1000).toISOString();
    r.set.now = T0 + 60_000;
    await runTick(r.deps);
    assertEquals((await r.log.events()).filter((e) => e.type === "started").length, 0);
  } finally {
    await r.clean();
  }
  // a WORK that was done before the activity: no started line after its done_at
  const q = await rig();
  try {
    q.set.tasks = [task("t-1", "InProgress")];
    q.set.now = T0;
    await issueWork(q.log);
    q.set.now = T0 + 10_000;
    await q.log.done("a-1", "done");
    q.set.activity = new Date(T0 + 50_000).toISOString();
    q.set.now = T0 + 60_000;
    await runTick(q.deps);
    assertEquals((await q.log.events()).filter((e) => e.type === "started").length, 0);
  } finally {
    await q.clean();
  }
});

Deno.test("L4: every tick records the adapter state of each registered session; a missing reading says why", async () => {
  const r = await rig([
    session("w1"),
    session("w2", { state: "retired" }),
    session("o1", { role: "orchestrator", handle: "" }),
    session("o2", { role: "orchestrator" }),
  ]);
  try {
    r.set.state = "working";
    r.set.tasks = [task("t-1", "InProgress")];
    await runTick(r.deps);
    r.set.now = T0 + 60_000;
    r.set.state = "idle";
    await runTick(r.deps);
    const rt = (await r.log.events()).filter((e) => e.type === "runtime");
    assertEquals(rt.length, 8); // 4 sessions x 2 ticks
    const row = (e: (typeof rt)[number]) =>
      e.type === "runtime" ? [e.session, e.state, e.reason ?? "", e.at].join("|") : "";
    const at1 = new Date(T0).toISOString();
    const at2 = new Date(T0 + 60_000).toISOString();
    assertEquals(rt.map(row), [
      `w1|working||${at1}`,
      `w2|not_read|L6 state retired|${at1}`,
      `o1|not_read|no adapter handle|${at1}`,
      `o2|working||${at1}`,
      `w1|idle||${at2}`,
      `w2|not_read|L6 state retired|${at2}`,
      `o1|not_read|no adapter handle|${at2}`,
      `o2|idle||${at2}`,
    ]);
    // an actionable worker is read again right before the notify decision (never a stale state)
    assertEquals(r.calls.filter((c) => c === "state:h-w1").length, 4);
  } finally {
    await r.clean();
  }
});

Deno.test("L4: an adapter that answers unknown (the production adapter does, on a failed read) is recorded with a reason", async () => {
  const r = await rig([session("w1")]);
  try {
    r.set.state = "unknown";
    r.set.tasks = [{ ...task("t-1", "Blocked"), openBlockers: ["t-9"] }];
    await runTick(r.deps);
    const rt = (await r.log.events()).filter((e) => e.type === "runtime");
    assertEquals(
      rt.map((e) => e.type === "runtime" ? [e.session, e.state, e.reason] : []),
      [["w1", "unknown", "the adapter could not read the pane state"]],
    );
  } finally {
    await r.clean();
  }
});

Deno.test("L4: a hung adapter read is bounded and recorded as unknown with a reason; the tick goes on", async () => {
  const r = await rig([session("w1"), session("w2")]);
  try {
    r.deps.stateReadTimeoutMs = 20;
    const orig = r.deps.notifier.state;
    r.deps.notifier.state = (h) => h === "h-w1" ? new Promise(() => {}) : orig(h);
    r.set.tasks = [{ ...task("t-1", "Blocked"), openBlockers: ["t-9"] }]; // WAIT: no second read
    await runTick(r.deps);
    const rt = (await r.log.events()).filter((e) => e.type === "runtime");
    assertEquals(
      rt.map((e) => e.type === "runtime" ? [e.session, e.state, e.reason] : []),
      [["w1", "unknown", "the adapter state read timed out"], ["w2", "idle", undefined]],
    );
  } finally {
    await r.clean();
  }
});

/** A stall opened at T0, one action closed 20 s later, and a tool call found 20 min later. */
async function stallClose(o: {
  kind?: "WORK" | "ASK" | "RUN";
  detail?: string;
  accepts?: string[];
  /** Absent: the action is not done. `by` absent: a record written before the field existed. */
  done?: { result: string; by?: "agent" | "baton" };
  activity?: number | null;
  /** Receives the number of `started` lines written. */
  onStarted?: (lines: number) => void;
}): Promise<string | undefined> {
  const dir = await tempDir();
  try {
    let now = T0;
    const log = new ActionLog(`${dir}/actions.jsonl`, () => new Date(now));
    await log.issue({
      id: "a-1",
      role: "worker",
      session: "w1",
      task: "t-1",
      kind: o.kind ?? "WORK",
      ...(o.detail ? { detail: o.detail } : {}),
      commands: [],
      accepts: o.accepts ?? ["done", "failed", "blocked:<task>"],
      input: {},
    });
    await log.stall({ session: "w1", phase: "open", since: new Date(T0).toISOString() });
    now = T0 + 20_000;
    if (o.done?.by) await log.done("a-1", o.done.result, o.done.by);
    else if (o.done) {
      const line = { type: "done", id: "a-1", done_at: new Date(now).toISOString() };
      await Deno.writeTextFile(
        `${dir}/actions.jsonl`,
        JSON.stringify({ ...line, result: o.done.result }) + "\n",
        { append: true },
      );
    }
    now = T0 + 25 * 60_000;
    const offset = o.activity === undefined ? 20 * 60_000 : o.activity;
    await closeStalls(
      {
        log,
        activityAfter: () =>
          Promise.resolve(offset === null ? null : new Date(T0 + offset).toISOString()),
      },
      "w1",
      {
        at: new Date(now).toISOString(),
        events: await log.events(),
        mine: [...(await log.actions()).values()],
      },
      true,
      undefined,
    );
    o.onStarted?.((await log.events()).filter((e) => e.type === "started").length);
    return (await stalls(log)).find((e) => e.phase === "close")?.started_at;
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

const iso = (offset: number) => new Date(T0 + offset).toISOString();

Deno.test("stall end: an action the session reported done had started by its done_at", async () => {
  const done = { result: "done", by: "agent" as const };
  assertEquals(await stallClose({ done }), iso(20_000));
  let lines = -1;
  const onStarted = (n: number) => lines = n;
  assertEquals(await stallClose({ done, activity: null, onStarted }), iso(20_000));
  assertEquals(lines, 0, "the done_at bound is not written as the action start");
  // an earlier tool call is still the start
  assertEquals(await stallClose({ done, activity: 10_000 }), iso(10_000));
  assertEquals(
    await stallClose({ done: { result: "blocked:t-9", by: "agent" }, activity: null }),
    iso(20_000),
  );
});

Deno.test("stall end: an action with no done keeps the first tool call after its issue", async () => {
  assertEquals(await stallClose({}), iso(20 * 60_000));
  assertEquals(await stallClose({ activity: null }), undefined);
});

Deno.test("stall end: a done baton wrote is no evidence of a start", async () => {
  const superseded = { result: "superseded", by: "baton" as const };
  assertEquals(await stallClose({ done: superseded }), undefined);
  const byBaton = { result: "done", by: "baton" as const };
  assertEquals(await stallClose({ done: byBaton }), iso(20 * 60_000));
  assertEquals(await stallClose({ done: byBaton, activity: null }), undefined);
});

Deno.test("stall end: a failed report counts only with a tool call up to its done_at", async () => {
  const failed = { result: "failed", by: "agent" as const };
  assertEquals(await stallClose({ done: failed, activity: null }), undefined);
  assertEquals(await stallClose({ done: failed }), undefined);
  assertEquals(await stallClose({ done: failed, activity: 10_000 }), iso(10_000));
  // a judgment answered `failed` did run
  const judged = { done: failed, detail: "judge", accepts: ["ok", "failed"], activity: null };
  assertEquals(await stallClose(judged), iso(20_000));
});

Deno.test("stall end: a done without `by` counts only if baton could not have written it", async () => {
  assertEquals(await stallClose({ done: { result: "done" }, activity: null }), iso(20_000));
  const undecided = [
    { done: { result: "precedent_hit" }, kind: "ASK", accepts: ["filled", "precedent_hit"] },
    { done: { result: "filled" }, kind: "ASK", accepts: ["filled", "precedent_hit"] },
    { done: { result: "yes" }, kind: "WORK", detail: "judge", accepts: ["yes", "no"] },
    { done: { result: "other" }, kind: "RUN", accepts: ["ok", "failed"] },
  ] as const;
  for (const c of undecided) {
    assertEquals(
      await stallClose({ ...c, accepts: [...c.accepts], activity: null }),
      undefined,
      c.done.result,
    );
  }
});

Deno.test("stall end: the earliest evidenced start wins, not the earliest issued action", async () => {
  const dir = await tempDir();
  try {
    let now = T0;
    const log = new ActionLog(`${dir}/actions.jsonl`, () => new Date(now));
    const issue = (id: string, kind: "ASK" | "RECEIVE") =>
      log.issue({
        id,
        role: "orchestrator",
        session: "w1",
        kind,
        commands: [],
        accepts: ["filled", "none"],
        input: {},
      });
    await issue("ask", "ASK");
    await log.stall({ session: "w1", phase: "open", since: new Date(T0).toISOString() });
    now = T0 + 60_000;
    await issue("receive", "RECEIVE");
    now = T0 + 2 * 60_000;
    await log.done("receive", "none", "agent");
    now = T0 + 20 * 60_000;
    await log.done("ask", "filled", "agent");
    now = T0 + 25 * 60_000;
    await closeStalls(
      { log, activityAfter: () => Promise.resolve(null) },
      "w1",
      {
        at: new Date(now).toISOString(),
        events: await log.events(),
        mine: [...(await log.actions()).values()],
      },
      true,
      undefined,
    );
    const close = (await stalls(log)).find((e) => e.phase === "close");
    assertEquals([close?.action, close?.started_at], ["receive", iso(2 * 60_000)]);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("stall: a new stall never reaches back over the start that closed an earlier one", async () => {
  const dir = await tempDir();
  try {
    const log = new ActionLog(`${dir}/actions.jsonl`, () => new Date(T0 + 30 * 60_000));
    await log.issue({
      id: "ask",
      role: "orchestrator",
      session: "w1",
      kind: "ASK",
      commands: [],
      accepts: ["filled"],
      input: {},
    });
    const open = { ...(await log.actions()).get("ask")!, issued_at: iso(0) };
    await openStallIfNeeded(
      { log, activityAfter: () => Promise.resolve(null) },
      "w1",
      {
        at: iso(30 * 60_000),
        events: [{
          type: "stall",
          session: "w1",
          phase: "close",
          at: iso(3 * 60_000),
          since: iso(0),
          action: "receive",
          started_at: iso(2 * 60_000),
          resolved: "started",
        }],
        mine: [],
      },
      true,
      false,
      open,
    );
    assertEquals((await stalls(log)).at(-1)?.since, iso(2 * 60_000));
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("stall end: a preempted action still resolves a later stall with its own evidence", async () => {
  const run = async (done: boolean, activity: number | null) => {
    const dir = await tempDir();
    try {
      let now = T0;
      const log = new ActionLog(`${dir}/actions.jsonl`, () => new Date(now));
      await log.issue({
        id: "ask",
        role: "orchestrator",
        session: "w1",
        kind: "ASK",
        commands: [],
        accepts: ["filled"],
        input: {},
      });
      // the stall that opened after the RECEIVE which preempted the ASK
      await log.stall({ session: "w1", phase: "open", since: iso(2 * 60_000) });
      now = T0 + 4 * 60_000;
      if (done) await log.done("ask", "filled", "agent");
      now = T0 + 30 * 60_000;
      await closeStalls(
        {
          log,
          activityAfter: () => Promise.resolve(activity === null ? null : iso(activity)),
        },
        "w1",
        {
          at: iso(30 * 60_000),
          events: await log.events(),
          mine: [...(await log.actions()).values()],
        },
        false,
        undefined,
      );
      const close = (await stalls(log)).find((e) => e.phase === "close");
      return [close?.resolved, close?.started_at];
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  };
  assertEquals(await run(true, null), ["started", iso(4 * 60_000)]);
  // an open one with nothing of its own is not resolved by whatever else ran
  assertEquals(await run(false, 10 * 60_000), ["cleared", undefined]);
});

Deno.test("stall end: the action that closed one stall does not close the next", async () => {
  const dir = await tempDir();
  try {
    let now = T0;
    const log = new ActionLog(`${dir}/actions.jsonl`, () => new Date(now));
    const issue = (id: string, kind: "ASK" | "RECEIVE") =>
      log.issue({
        id,
        role: "orchestrator",
        session: "w1",
        kind,
        commands: [],
        accepts: ["filled", "none"],
        input: {},
      });
    const deps = { log, activityAfter: () => Promise.resolve(null) };
    const tick = async (open: "ask" | undefined, can: boolean) => {
      const actions = await log.actions();
      await updateStall(
        deps,
        "w1",
        {
          at: new Date(now).toISOString(),
          events: await log.events(),
          mine: [...actions.values()],
        },
        can,
        open ? actions.get(open) : undefined,
      );
    };
    await issue("ask", "ASK");
    await log.stall({ session: "w1", phase: "open", since: iso(0) });
    now = T0 + 60_000;
    await issue("receive", "RECEIVE");
    now = T0 + 2 * 60_000;
    await log.done("receive", "none", "agent");
    now = T0 + 3 * 60_000;
    await tick("ask", true);
    await tick("ask", true);
    now = T0 + 20 * 60_000;
    await log.done("ask", "filled", "agent");
    await tick(undefined, false);
    const closes = (await stalls(log)).filter((e) => e.phase === "close");
    assertEquals(closes.map((e) => [e.action, e.started_at]), [
      ["receive", iso(2 * 60_000)],
      ["ask", iso(20 * 60_000)],
    ]);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
