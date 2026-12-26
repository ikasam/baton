// The pure dispatch decision: eligibility, ordering, capacity, idle-vs-create, the EPIC limit,
// usage throttling (with the direct-user-request exemption and `unknown`).
import { assert, assertEquals } from "./deps.ts";
import { decideOrchestrator } from "../src/core/decide.ts";
import { decideDispatch, epicOf, ineligibleReason } from "../src/dispatch/decide.ts";
import { parseUsage, readUsage, throttle } from "../src/dispatch/usage.ts";
import { dispatchInput, holdsOnlyBlocked } from "../src/dispatch/view.ts";
import {
  type AncestorInfo,
  DEFAULT_DISPATCH_POLICY,
  type DispatchTask,
  type DispatchView,
  type UsageReading,
  type WorkerSlot,
} from "../src/dispatch/types.ts";

const task = (id: string, o: Partial<DispatchTask> = {}): DispatchTask => ({
  id,
  title: id,
  type: "task",
  status: "Open",
  holder: "none",
  assignee: "",
  labels: [],
  openBlockers: [],
  chain: [],
  ...o,
});
const epic = (id: string, o: Partial<AncestorInfo> = {}): AncestorInfo => ({
  id,
  type: "epic",
  status: "Open",
  holder: "none",
  assignee: "",
  labels: [],
  ...o,
});
const worker = (id: string, runtime: WorkerSlot["runtime"], activeTasks = 0): WorkerSlot => ({
  id,
  runtime,
  activeTasks,
});
const KNOWN: UsageReading = { known: true, weekShare: 0.5, fiveHourShare: 0.2, observedAt: "x" };
const view = (o: Partial<DispatchView> = {}): DispatchView => ({
  queue: [],
  workers: [],
  usage: KNOWN,
  policy: { ...DEFAULT_DISPATCH_POLICY, cwd: "/work" },
  epicDispatches: {},
  ...o,
});
const dispatchOf = (v: DispatchView) => {
  const a = decideDispatch(v);
  assert(a?.kind === "DISPATCH", JSON.stringify(a));
  return a;
};
const waitOf = (v: DispatchView) => {
  const a = decideDispatch(v);
  assert(a?.kind === "WAIT", JSON.stringify(a));
  return a.source;
};

Deno.test("dispatch: nothing eligible is no decision (plain WAIT upstream)", () => {
  assertEquals(decideDispatch(view()), null);
  assertEquals(decideDispatch(view({ queue: [task("t-1", { type: "gate" })] })), null);
});

Deno.test("dispatch: eligibility exclusions", () => {
  const excluded: [string, DispatchTask][] = [
    ["gate", task("t-g", { type: "gate" })],
    ["needs-reply", task("t-n", { labels: ["needs-reply"] })],
    ["request", task("t-r", { labels: ["request"] })],
    ["held by the user", task("t-u", { holder: "user", assignee: "user" })],
    ["open blocker", task("t-b", { openBlockers: ["t-x"] })],
    ["not open", task("t-d", { status: "Deferred" })],
    [
      "child of an epic held by a worker",
      task("t-c", {
        chain: [epic("t-e", { holder: "worker", assignee: "w-1", status: "Hooked" })],
      }),
    ],
  ];
  for (const [name, t] of excluded) {
    assert(ineligibleReason(t) !== undefined, name);
    assertEquals(decideDispatch(view({ queue: [t] })), null, name);
  }
  // An epic nobody holds does not exclude its children.
  assertEquals(ineligibleReason(task("t-ok", { chain: [epic("t-e")] })), undefined);
});

Deno.test("dispatch: the higher priority (smaller number) goes first, whatever its id", () => {
  const q = [
    task("t-a", { priority: 3 }),
    task("t-b", { priority: 2 }),
    task("t-c", { priority: 0 }),
  ];
  assertEquals(dispatchOf(view({ queue: q })).target, "t-c");
  // within one priority, the id order
  const same = [task("t-b", { priority: 1 }), task("t-a", { priority: 1 }), task("t-0")];
  assertEquals(dispatchOf(view({ queue: same })).target, "t-a");
});

Deno.test("dispatch: a task with no readable priority counts as P2", () => {
  const after = [task("t-a"), task("t-b", { priority: 1 })];
  assertEquals(dispatchOf(view({ queue: after })).target, "t-b");
  const before = [task("t-a", { priority: 3 }), task("t-b")];
  assertEquals(dispatchOf(view({ queue: before })).target, "t-b");
  const tie = [task("t-b", { priority: 2 }), task("t-a")];
  assertEquals(dispatchOf(view({ queue: tie })).target, "t-a");
});

Deno.test("dispatch: after a task held back by the EPIC limit, the next one by priority", () => {
  const q = [
    task("t-a", { priority: 3 }),
    task("t-b", { priority: 0, chain: [epic("t-e")] }),
    task("t-c", { priority: 1 }),
  ];
  const v = view({ queue: q, epicDispatches: { "t-e": DEFAULT_DISPATCH_POLICY.epicLimit } });
  assertEquals(dispatchOf(v).target, "t-c");
});

Deno.test("dispatch: after a throttled task, the next one by priority", () => {
  // usage throttles everything but direct user requests: the P0 and P1 tasks are skipped
  const usage: UsageReading = { ...KNOWN, weekShare: 0.95 };
  const q = [
    task("t-a", { priority: 3, requestLinked: true }),
    task("t-b", { priority: 0 }),
    task("t-c", { priority: 1 }),
    task("t-d", { priority: 2, requestLinked: true }),
  ];
  assertEquals(dispatchOf(view({ queue: q, usage })).target, "t-d");
});

Deno.test("dispatch: at one priority the oldest eligible task by id, one DISPATCH per decision", () => {
  const a = dispatchOf(
    view({ queue: [task("t-c"), task("t-gate", { type: "gate" }), task("t-a"), task("t-b")] }),
  );
  assertEquals([a.target, a.to], ["t-a", "w-1"]);
  assertEquals(a.accepts, ["ok", "failed"]);
  assertEquals(a.commands, ["baton dispatch t-a --to w-1 --create --model sonnet --cwd /work"]);
});

Deno.test("dispatch: an idle worker with no active task is reused, else a new w-<n> is created", () => {
  const q = [task("t-1")];
  // idle and free -> reuse, no create flags
  const reuse = dispatchOf(
    view({ queue: q, workers: [worker("w-2", "idle"), worker("w-1", "working", 1)] }),
  );
  assertEquals(reuse.commands, ["baton dispatch t-1 --to w-2"]);
  // idle but holding a task, or working: create w-3 (next number), within the cap of 2? no: cap
  const full = view({ queue: q, workers: [worker("w-1", "idle", 1), worker("w-2", "working", 1)] });
  assertEquals(waitOf(full), "no_capacity");
  const room = view({
    queue: q,
    workers: [worker("w-1", "working", 1), worker("w-7", "stopped")],
  });
  assertEquals(dispatchOf(room).to, "w-8", "numbering goes past every id in L6, stopped included");
});

Deno.test("dispatch: capacity counts live sessions only; the cap is the policy's", () => {
  const q = [task("t-1")];
  const two = [worker("w-1", "working", 1), worker("w-2", "starting")];
  assertEquals(waitOf(view({ queue: q, workers: two })), "no_capacity");
  // exited / absent / stopped sessions do not count
  const dead = [worker("w-1", "exited"), worker("w-2", "absent"), worker("w-3", "stopped")];
  assertEquals(dispatchOf(view({ queue: q, workers: dead })).to, "w-4");
  // a larger cap admits a third worker
  const policy = { ...DEFAULT_DISPATCH_POLICY, cwd: "/work", maxWorkers: 3 };
  assertEquals(dispatchOf(view({ queue: q, workers: two, policy })).to, "w-3");
  // unknown runtime state counts as live and is never targeted
  assertEquals(
    waitOf(view({ queue: q, workers: [worker("w-1", "unknown"), worker("w-2", "unknown")] })),
    "no_capacity",
  );
});

Deno.test("dispatch: a worker holding only Blocked work does not count against maxWorkers (bt-0nv)", () => {
  const q = [task("t-5vb")];
  const one = { ...DEFAULT_DISPATCH_POLICY, cwd: "/work", maxWorkers: 1 };
  const blocked: WorkerSlot = { ...worker("w-5", "idle", 1), blockedOnly: true };
  // the deadlock: w-5 holds bt-yjg, blocked on the task that needs a new worker
  assertEquals(
    waitOf(view({ queue: q, workers: [worker("w-5", "idle", 1)], policy: one })),
    "no_capacity",
  );
  assertEquals(dispatchOf(view({ queue: q, workers: [blocked], policy: one })).to, "w-6");
  // a worker that also holds unblocked work still counts
  assertEquals(
    waitOf(view({ queue: q, workers: [blocked, worker("w-6", "working", 1)], policy: one })),
    "no_capacity",
  );
});

Deno.test("dispatch: the snapshot's noCapacity applies the blocked-only exemption (bt-0nv)", () => {
  const blocked: WorkerSlot = { ...worker("w-5", "idle", 1), blockedOnly: true };
  const workers = [blocked, worker("w-6", "working", 1)];
  const at = (maxWorkers: number) =>
    (dispatchInput(view({ workers, policy: { ...DEFAULT_DISPATCH_POLICY, maxWorkers } })) as {
      noCapacity: boolean;
    }).noCapacity;
  // two live workers, one blocked-only: a cap of 2 leaves a slot, a cap of 1 does not
  assertEquals([at(2), at(1)], [false, true]);
});

Deno.test("dispatch: holdsOnlyBlocked is true only for a non-empty, all-Blocked holding", () => {
  const t = (status: string) => ({ state: { status } });
  assertEquals(holdsOnlyBlocked([]), false);
  assertEquals(holdsOnlyBlocked([t("Blocked")]), true);
  assertEquals(holdsOnlyBlocked([t("Blocked"), t("Hooked")]), false);
});

Deno.test("dispatch: the model comes from the label table, first sorted label wins, else default", () => {
  const create = (t: DispatchTask) => dispatchOf(view({ queue: [t] })).commands[0];
  assert(create(task("t-1")).includes("--model sonnet"));
  assert(create(task("t-1", { labels: ["x", "model:opus"] })).includes("--model opus"));
  assert(create(task("t-1", { labels: ["model:sonnet", "model:opus"] })).includes("--model opus"));
});

Deno.test("dispatch: R11(3) stops at 3 dispatches per EPIC and says so", () => {
  const child = (id: string, e: string) => task(id, { chain: [epic(e)] });
  const at3 = view({ queue: [child("t-1", "t-e")], epicDispatches: { "t-e": 3 } });
  assertEquals(waitOf(at3), "epic_dispatch_limit");
  // 2 so far: still allowed
  assertEquals(dispatchOf({ ...at3, epicDispatches: { "t-e": 2 } }).target, "t-1");
  // another EPIC's task is dispatched past the limited one; no EPIC means no limit
  const mixed = view({
    queue: [child("t-1", "t-e"), child("t-2", "t-f"), task("t-3")],
    epicDispatches: { "t-e": 3 },
  });
  assertEquals(dispatchOf(mixed).target, "t-2");
  assertEquals(
    dispatchOf({ ...mixed, queue: [task("t-3")], epicDispatches: { "t-e": 9 } }).target,
    "t-3",
  );
  // an epic task counts against itself
  const self = view({ queue: [task("t-e", { type: "epic" })], epicDispatches: { "t-e": 3 } });
  assertEquals(waitOf(self), "epic_dispatch_limit");
  assertEquals(epicOf(task("t-x", { chain: [epic("t-p"), epic("t-q")] })), "t-p");
});

Deno.test("usage: throttle at week >= 0.90 or five-hour >= 0.95, user requests never", () => {
  const plain = task("t-1");
  const userChild = task("t-2", { chain: [epic("t-r", { labels: ["request"] })] });
  const own = task("t-3", { labels: ["request"] });
  const week: UsageReading = { known: true, weekShare: 0.9, fiveHourShare: 0.1, observedAt: "x" };
  const five: UsageReading = { known: true, weekShare: 0.1, fiveHourShare: 0.95, observedAt: "x" };
  const edge: UsageReading = {
    known: true,
    weekShare: 0.899,
    fiveHourShare: 0.949,
    observedAt: "x",
  };
  assertEquals(throttle(week, plain).throttled, true);
  assertEquals(throttle(five, plain).throttled, true);
  assertEquals(throttle(edge, plain).throttled, false);
  for (const u of [week, five]) {
    assertEquals(throttle(u, userChild).throttled, false, "request ancestry is never throttled");
    assertEquals(throttle(u, own).throttled, false);
    // linked to a request by `baton request plan` (bt-rcq.31): its own link, or an ancestor's
    const linked = task("t-4", { requestLinked: true });
    const linkedChild = task("t-5", { chain: [epic("t-e", { requestLinked: true })] });
    assertEquals(throttle(u, linked).throttled, false, "a task linked to a request");
    assertEquals(throttle(u, linkedChild).throttled, false, "a child of a linked task");
  }
  const unknown: UsageReading = { known: false, reason: "none" };
  assertEquals(throttle(unknown, plain).throttled, false);
});

Deno.test("usage: a throttled non-user task is withheld with a WAIT reason, a user one is dispatched", () => {
  const hot: UsageReading = { known: true, weekShare: 0.95, fiveHourShare: 0.1, observedAt: "x" };
  const plain = task("t-1");
  const user = task("t-2", { chain: [epic("t-r", { labels: ["request"] })] });
  assertEquals(waitOf(view({ queue: [plain], usage: hot })), "usage_throttled");
  // the throttled older task is skipped, not a block on the user's task behind it
  assertEquals(dispatchOf(view({ queue: [plain, user], usage: hot })).target, "t-2");
  // unknown usage never withholds
  assertEquals(
    dispatchOf(view({ queue: [plain], usage: { known: false, reason: "no usage.json" } })).target,
    "t-1",
  );
});

Deno.test("usage: parse, staleness and unknown on the injected clock", async () => {
  const now = new Date("2026-12-02T10:00:00Z");
  const body = (at: string, w = 0.5, f = 0.2) =>
    JSON.stringify({ week_share: w, five_hour_share: f, observed_at: at });
  assertEquals(parseUsage(body("2026-12-02T09:50:00Z"), now).known, true);
  assertEquals(parseUsage(body("2026-12-02T09:44:00Z"), now).known, false, "older than 15 min");
  assertEquals(parseUsage(body("2026-12-02T09:50:00Z", 1.5), now).known, false, "out of range");
  assertEquals(parseUsage("not json", now).known, false);
  assertEquals(parseUsage(body("garbage"), now).known, false);
  const missing = await readUsage("/nonexistent-dir", now);
  assertEquals(missing.known, false);
  const fake = await readUsage(
    "/x",
    now,
    () => Promise.resolve(body("2026-12-02T09:59:00Z", 0.93)),
  );
  assert(fake.known && fake.weekShare === 0.93);
});

Deno.test("orchestrator order: RECEIVE > stop > DISPATCH > WAIT", () => {
  const dispatch = view({ queue: [task("t-1")] });
  const turn = { id: "h1", session: "o", at: "2026-12-02T00:00:00Z" };
  const base = { session: "o", turns: [], referenced: new Set<string>() };
  // DISPATCH when nothing else is pending
  assertEquals(decideOrchestrator({ receive: base, dispatch }).kind, "DISPATCH");
  // a pending human turn comes first
  assertEquals(
    decideOrchestrator({ receive: { ...base, turns: [turn] }, dispatch }).kind,
    "RECEIVE",
  );
  // a lifecycle stop beats DISPATCH
  const stop = decideOrchestrator({ receive: base, dispatch, lifecycleStop: "day_end" });
  assertEquals(stop.kind, "STOP");
  // RECEIVE even beats the stop (as before)
  assertEquals(
    decideOrchestrator({ receive: { ...base, turns: [turn] }, dispatch, lifecycleStop: "away" })
      .kind,
    "RECEIVE",
  );
  // no queue: WAIT none; held back: WAIT with the reason
  assertEquals(decideOrchestrator({ receive: base, dispatch: view() }), {
    kind: "WAIT",
    source: "none",
    commands: [],
    accepts: ["none"],
  });
  const held = decideOrchestrator({
    receive: base,
    dispatch: view({
      queue: [task("t-1", { chain: [epic("t-e")] })],
      epicDispatches: { "t-e": 3 },
    }),
  });
  assert(held.kind === "WAIT" && held.source === "epic_dispatch_limit");
  assertEquals(decideOrchestrator({ receive: base }).kind, "WAIT");
});
