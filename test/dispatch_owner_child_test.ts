// bt-rcq.41 / bt-rcq.42: with one worker slot the owner of an EPIC held the only slot while it
// waited for the children its PLAN created, and the children waited for a slot (`no_capacity`).
// The owner now takes its own planned children through its own `next` (`baton task take`): no
// orchestrator DISPATCH, so nothing is counted against the EPIC window (R11 (3)).

import { assert, assertEquals } from "./deps.ts";
import { decide, type TaskView, type WorkerView } from "../src/core/decide.ts";
import { INIT } from "../src/core/task.ts";
import { epicActionOf, type EpicFacts } from "../src/epic/model.ts";
import { decideDispatch, ownerMayTake } from "../src/dispatch/decide.ts";
import {
  type AncestorInfo,
  DEFAULT_DISPATCH_POLICY,
  type DispatchTask,
  type DispatchView,
} from "../src/dispatch/types.ts";
import { epicDispatchWindow } from "../src/dispatch/view.ts";
import { acquireDirLock } from "../src/log/lock.ts";
import { readEpicFacts } from "../src/epic/facts.ts";
import type { ChildInfo, TaskStore } from "../src/store/port.ts";
import { snapshot } from "../src/tick/tick.ts";
import { daySetup } from "./day_support.ts";

// ---- decide(): the owner takes the next startable child ------------------------------------

const epicTask = (facts: EpicFacts | null, over: Partial<TaskView> = {}): TaskView => ({
  id: "E",
  title: "E",
  state: { ...INIT, status: "InProgress", assignee: "AgentA", started: true },
  openBlockers: [],
  type: "epic",
  epic: facts,
  ...over,
});
const other = (id: string, status: "Hooked" | "Blocked"): TaskView => ({
  id,
  title: id,
  state: { ...INIT, status, assignee: "AgentA" },
  openBlockers: status === "Blocked" ? ["x"] : [],
});
const view = (tasks: TaskView[]): WorkerView => ({ session: "w1", tasks });
const kid = (id: string, closed: boolean, claimable = false) => ({
  id,
  closed,
  ...(claimable ? { claimable } : {}),
});

Deno.test("owner decide(): a startable child is taken, the first by id; nothing startable holds the epic", () => {
  const a = decide(
    "worker",
    view([epicTask({ children: [kid("E.1", true), kid("E.2", false, true), kid("E.3", false)] })]),
  );
  assert(a.kind === "RUN", JSON.stringify(a));
  assertEquals([a.task, a.commands], ["E.2", ["baton task take E.2 --session w1"]]);
  const first = decide(
    "worker",
    view([epicTask({ children: [kid("E.3", false, true), kid("E.2", false, true)] })]),
  );
  assert(first.kind === "RUN" && first.task === "E.2", JSON.stringify(first));
  // an open child that cannot be taken yet (its blocker is open) is waited for
  const w = decide(
    "worker",
    view([epicTask({ children: [kid("E.1", false), kid("E.2", false)] })]),
  );
  assert(w.kind === "WAIT" && w.source === "task:E.1", JSON.stringify(w));
});

Deno.test("owner decide(): no take while the worker holds a task besides the EPIC; a held child starts first", () => {
  const facts = { children: [kid("E.1", false, true)] };
  const busy = decide("worker", view([epicTask(facts), other("T-9", "Blocked")]));
  assert(busy.kind !== "RUN", JSON.stringify(busy));
  // a child already taken and Hooked is started before another is taken
  const started = decide("worker", view([epicTask(facts), other("E.0", "Hooked")]));
  assert(started.kind === "RUN" && started.task === "E.0", JSON.stringify(started));
  assertEquals(started.commands, ["baton task start E.0 --session w1"]);
  // unreadable facts: never a take
  assert(decide("worker", view([epicTask(null)])).kind === "WAIT");
});

Deno.test("epicActionOf: a takeable child is a CAN action (R11 (1)), plan and close are unchanged", () => {
  assertEquals(epicActionOf("E", { children: [kid("E.1", false, true)] }), "take");
  assertEquals(epicActionOf("E", { children: [kid("E.1", false)] }), "none");
  assertEquals(epicActionOf("E", { children: [] }), "plan");
  assertEquals(epicActionOf("E", { children: [kid("E.1", true)] }), "close");
  assertEquals(epicActionOf("E", null), "unknown");
});

// ---- the orchestrator side ---------------------------------------------------------------------

const epicInfo = (id: string): AncestorInfo => ({
  id,
  type: "epic",
  status: "InProgress",
  holder: "worker",
  assignee: "w-3",
  labels: [],
});
const child = (id: string, epic: string, o: Partial<DispatchTask> = {}): DispatchTask => ({
  id,
  title: id,
  type: "task",
  status: "Open",
  holder: "none",
  assignee: "",
  labels: [],
  openBlockers: [],
  chain: [epicInfo(epic)],
  planned: true,
  ...o,
});

Deno.test("at the one-slot cap the orchestrator does not dispatch a planned child: WAIT no_capacity", () => {
  const v: DispatchView = {
    queue: [child("e-1.1", "e-1")],
    workers: [{ id: "w-3", runtime: "idle", activeTasks: 1 }],
    usage: { known: false, reason: "none" },
    policy: { ...DEFAULT_DISPATCH_POLICY, maxWorkers: 1, cwd: "/work" },
    epicDispatches: {},
  };
  const a = decideDispatch(v);
  assert(a?.kind === "WAIT" && a.source === "no_capacity", JSON.stringify(a));
});

Deno.test("ownerMayTake: only a planned child while everything held is an EPIC of its chain", () => {
  const t = child("e-1.1", "e-1");
  assertEquals(ownerMayTake(t, [{ id: "e-1", type: "epic" }]), true);
  assertEquals(ownerMayTake(t, [{ id: "e-1", type: "epic" }, { id: "x-1" }]), false);
  assertEquals(ownerMayTake(t, [{ id: "e-9", type: "epic" }]), false);
  assertEquals(ownerMayTake({ ...t, planned: false }, [{ id: "e-1", type: "epic" }]), false);
});

// ---- end to end ----------------------------------------------------------------------------------

const PLAN_3 = {
  children: [
    { title: "first", description: "do the first thing" },
    { title: "second", description: "do the second thing", depends_on: [0] },
    { title: "third", description: "do the third thing", depends_on: [1] },
  ],
};

Deno.test("EPIC dispatched, PLAN makes 3 chained children: all three reach the owner in turn; no dispatch is counted", async () => {
  const d = await daySetup();
  try {
    d.useClock();
    await d.addWorker("w1", "idle", "working");
    d.fake.add({ id: "E", type: "epic", status: "InProgress", holder: "worker", assignee: "w1" });
    // the PLAN
    const plan = await d.workerNext("w1");
    assertEquals(plan.head, "ACTION PLAN E");
    const file = `${d.stateDir}/plan.json`;
    await Deno.writeTextFile(file, JSON.stringify(PLAN_3));
    const done = await d.h.cli("done", plan.p.id, "--result", "filled", "--file", file);
    assertEquals(done.code, 0, done.errs.join("\n"));
    const ids = ["E.1", "E.2", "E.3"];
    for (const [i, id] of ids.entries()) {
      // the owner is offered exactly the next child; a later one is still blocked
      const t = await d.workerNext("w1");
      // (the previous round's last `next` already printed it, so it may read "still open")
      assert(t.head.startsWith(`ACTION RUN ${id}`), t.lines.join("\n"));
      assert(t.p.commands[0].startsWith(`baton task take ${id} --session w1`), t.p.commands[0]);
      const took = await d.runLine(t.p);
      assertEquals(took.code, 0, took.errs.join("\n"));
      assertEquals(
        [d.fake.tasks.get(id)!.status, d.fake.tasks.get(id)!.assignee],
        ["Hooked", "w1"],
      );
      assertEquals((await d.h.cli("done", t.p.id, "--result", "ok")).code, 0);
      // then it starts it and works it
      const s = await d.workerNext("w1");
      assertEquals(s.head, `ACTION RUN ${id}`);
      assert(s.p.commands[0].startsWith(`baton task start ${id} --session w1`), s.p.commands[0]);
      assertEquals((await d.runLine(s.p)).code, 0);
      assertEquals((await d.h.cli("done", s.p.id, "--result", "ok")).code, 0);
      const w = await d.workerNext("w1");
      assertEquals(w.head, `ACTION WORK ${id}`);
      // the child is done: closed, and its dependents are unblocked
      d.fake.setStatus(id, "Closed");
      for (const t of d.fake.tasks.values()) {
        t.openBlockers = t.openBlockers.filter((b) => b !== id);
      }
      assertEquals((await d.h.cli("done", w.p.id, "--result", "done")).code, 0);
      const next = await d.workerNext("w1");
      if (i < ids.length - 1) {
        // (the WORK action is superseded by what is decided now)
        assert(next.head.includes(`RUN ${ids[i + 1]}`), next.head);
      } else {
        // bt-rcq.43: all three are closed but none recorded a PR (the shape of bt-o35), so there is
        // no CLOSE_EPIC: the owner is told what to record
        assertEquals(next.head, "ACTION WAIT no_pr:E.1", next.lines.join("\n"));
        assert(next.lines.join("\n").includes("no-pr"), next.lines.join("\n"));
      }
    }
    // E.1 and E.2 record a PR; E.3 is marked `no-pr`: now the EPIC may close
    d.fake.externalRefs.set("E.1", "https://github.com/o/r/pull/1");
    d.fake.externalRefs.set("E.2", "https://github.com/o/r/pull/2");
    d.fake.tasks.get("E.3")!.labels = ["baton", "no-pr"];
    d.h.ctx.makePrPort = () => ({ state: () => Promise.resolve("merged" as const) });
    assertEquals((await d.workerNext("w1")).head, "ACTION CLOSE_EPIC E");
    // R11 (3): a PLAN is the worker making its own subtasks, so nothing counts against the EPIC
    const win = epicDispatchWindow(await d.events(), new Date(), 10 * 365 * 24 * 3_600_000);
    assertEquals(win.counts["E"], undefined);
    assertEquals((await d.execs("dispatch ")).length, 0);
  } finally {
    await d.cleanup();
  }
});

Deno.test("baton task take refuses what is not the owner's own planned child", async () => {
  const d = await daySetup();
  try {
    d.useClock();
    await d.addWorker("w1", "idle", "working");
    d.fake.add({ id: "E", type: "epic", status: "InProgress", holder: "worker", assignee: "w1" });
    const ok = (id: string, o: Partial<DispatchTask> = {}) => {
      d.fake.addChild("E", id, { chain: [epicInfo("E")], planned: true, ...o });
    };
    const take = (id: string, session = "w1") =>
      d.h.exec(
        `baton task take ${id} --session ${session} --state-dir ${d.stateDir} --beads-dir /beads-fake`,
      );
    ok("E.1", { planned: false }); // pending: not committed by the PLAN
    ok("E.2", { openBlockers: ["E.1"] });
    ok("E.3", { status: "Hooked", assignee: "w2" });
    d.fake.add({ id: "X.1", chain: [epicInfo("Z")], planned: true }); // another EPIC's child
    for (const id of ["E.1", "E.2", "E.3", "X.1", "nope"]) {
      const r = await take(id);
      assertEquals(r.code, 1, `${id}: ${r.lines.join("\n")}`);
      assert(r.errs.join("\n").includes("refused"), `${id}: ${r.errs.join("\n")}`);
    }
    // a worker that holds nothing of this EPIC may not take its child either
    await d.addWorker("w2", "idle", "working");
    ok("E.4");
    assertEquals((await take("E.4", "w2")).code, 1);
    assertEquals(d.fake.tasks.get("E.4")!.assignee, "");
    // the owner may
    assertEquals((await take("E.4")).code, 0);
    assertEquals(d.fake.tasks.get("E.4")!.assignee, "w1");
  } finally {
    await d.cleanup();
  }
});

Deno.test("a child a reason-2 retire left Blocked (its blockers closed) is takeable: unblocked, then handed over", async () => {
  const d = await daySetup();
  try {
    d.useClock();
    await d.addWorker("w1", "idle", "working");
    d.fake.add({ id: "E", type: "epic", status: "InProgress", holder: "worker", assignee: "w1" });
    d.fake.addChild("E", "E.1", { planned: true, status: "Blocked" });
    d.fake.planMarks.set("E.1", "h:0");
    const r = await d.h.exec(
      `baton task take E.1 --session w1 --state-dir ${d.stateDir} --beads-dir /beads-fake`,
    );
    assertEquals(r.code, 0, r.errs.join("\n"));
    assertEquals(
      [d.fake.tasks.get("E.1")!.status, d.fake.tasks.get("E.1")!.assignee],
      ["Hooked", "w1"],
    );
    // one that is still blocked is refused, nothing written
    d.fake.addChild("E", "E.2", { planned: true, status: "Blocked", openBlockers: ["E.9"] });
    const s = await d.h.exec(
      `baton task take E.2 --session w1 --state-dir ${d.stateDir} --beads-dir /beads-fake`,
    );
    assertEquals(s.code, 1);
    assertEquals(d.fake.tasks.get("E.2")!.assignee, "");
  } finally {
    await d.cleanup();
  }
});

Deno.test("readEpicFacts marks a `blocked` planned child claimable once its blockers are closed", async () => {
  const kid = (id: string, o: Partial<ChildInfo>): ChildInfo => ({
    id,
    status: "open",
    closed: false,
    planned: true,
    blockers: [],
    assignee: "",
    ...o,
  });
  const store = {
    listChildren: () =>
      Promise.resolve([
        kid("E.1", { status: "closed", closed: true }),
        kid("E.2", { status: "blocked", blockers: ["E.1"] }),
        kid("E.3", { status: "blocked", blockers: ["E.2"] }),
      ]),
  } as unknown as TaskStore;
  const facts = await readEpicFacts({ store, events: [] }, "E");
  assertEquals(facts?.children.filter((c) => c.claimable).map((c) => c.id), ["E.2"]);
});

Deno.test("baton task take runs under the dispatch lock: a held lock refuses it, nothing is written", async () => {
  const d = await daySetup();
  try {
    d.useClock();
    await d.addWorker("w1", "idle", "working");
    d.fake.add({ id: "E", type: "epic", status: "InProgress", holder: "worker", assignee: "w1" });
    d.fake.addChild("E", "E.1", { planned: true });
    d.fake.planMarks.set("E.1", "h:0");
    d.h.ctx.gateLock = { pollMs: 1, polls: 3 };
    const dispatch = `${d.stateDir}/locks/dispatch.lock`;
    const line =
      `baton task take E.1 --session w1 --state-dir ${d.stateDir} --beads-dir /beads-fake`;
    const held = await acquireDirLock({ dir: dispatch, what: "test dispatch" });
    const r = await d.h.exec(line);
    assertEquals(r.code, 1);
    assert(r.errs.join("\n").includes("dispatch lock"), r.errs.join("\n"));
    assertEquals(d.fake.tasks.get("E.1")!.assignee, "");
    await held();
    // released: the take goes through, and the lock is free again afterwards
    d.h.ctx.gateLock = { pollMs: 2, polls: 2000 };
    assertEquals((await d.h.exec(line)).code, 0);
    assertEquals(d.fake.tasks.get("E.1")!.assignee, "w1");
    await (await acquireDirLock({ dir: dispatch, what: "d" }))();
  } finally {
    await d.cleanup();
  }
});

// ---- the pilot scope, and what R11 (1) records (Codex review of the first version) ------------

Deno.test("a child outside the pilot scope is not takeable: the owner waits, an in-scope sibling is taken", async () => {
  const d = await daySetup();
  try {
    d.useClock();
    await Deno.writeTextFile(`${d.stateDir}/dispatch-policy.json`, `{"scopeLabel":"baton"}`);
    await d.addWorker("w1", "idle", "working");
    d.fake.add({ id: "E", type: "epic", status: "InProgress", holder: "worker", assignee: "w1" });
    const child = (id: string, labels: string[]) => {
      d.fake.addChild("E", id, { labels, planned: true });
      d.fake.planMarks.set(id, "h:0");
    };
    child("E.1", []); // no scope label: dispatch would refuse it, so take must not be printed
    const waits = await d.workerNext("w1");
    assertEquals(waits.head, "ACTION WAIT task:E.1");
    child("E.2", ["baton"]);
    const takes = await d.workerNext("w1");
    assert(takes.head.startsWith("ACTION RUN E.2"), takes.head); // not starved by E.1
  } finally {
    await d.cleanup();
  }
});

Deno.test("the snapshot records `take` only for an owner that holds nothing but EPICs", () => {
  const facts: EpicFacts = { children: [kid("E.1", false, true)] };
  const rec = (tasks: TaskView[]) =>
    (snapshot("w1", view(tasks)) as { tasks: { id: string; epic_action?: string }[] }).tasks
      .find((t) => t.id === "E")?.epic_action;
  assertEquals(rec([epicTask(facts)]), "take");
  assertEquals(rec([epicTask(facts), other("T-9", "Blocked")]), "none");
  assertEquals(rec([epicTask({ children: [] })]), "plan"); // plan and close are unchanged
});
