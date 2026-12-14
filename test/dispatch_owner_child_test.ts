// bt-rcq.41: with one worker slot, the owner of an EPIC held the only slot while waiting for the
// children its PLAN created, and the children waited for a slot (`no_capacity`). A planned child
// now goes to the idle owner of its EPIC while the owner holds nothing but that EPIC.

import { assert, assertEquals } from "./deps.ts";
import { decideDispatch, ownerMayTake } from "../src/dispatch/decide.ts";
import {
  type AncestorInfo,
  DEFAULT_DISPATCH_POLICY,
  type DispatchTask,
  type DispatchView,
  type WorkerSlot,
} from "../src/dispatch/types.ts";
import { SessionRegistry } from "../src/log/sessions.ts";
import { tempDir } from "./scratch_db.ts";
import { FakeRuntime, FakeStore, harness, lastJson } from "./dispatch_support.ts";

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
const owner = (o: Partial<WorkerSlot> = {}): WorkerSlot => ({
  id: "w-3",
  runtime: "idle",
  activeTasks: 1,
  ownedEpics: ["e-1"],
  ...o,
});
const view = (queue: DispatchTask[], workers: WorkerSlot[]): DispatchView => ({
  queue,
  workers,
  usage: { known: false, reason: "none" },
  policy: { ...DEFAULT_DISPATCH_POLICY, maxWorkers: 1, cwd: "/work" },
  epicDispatches: {},
});

Deno.test("owner takes a planned child at the one-slot cap instead of WAIT no_capacity", () => {
  const a = decideDispatch(view([child("e-1.1", "e-1")], [owner()]));
  assert(a?.kind === "DISPATCH", JSON.stringify(a));
  assertEquals([a.target, a.to], ["e-1.1", "w-3"]);
  assertEquals(a.commands, ["baton dispatch e-1.1 --to w-3"]); // no --create: a live worker
});

Deno.test("no owner path: a busy owner, another task, another EPIC, an unplanned child", () => {
  const waitsNoCapacity = (v: DispatchView) => {
    const a = decideDispatch(v);
    assert(a?.kind === "WAIT", JSON.stringify(a));
    assertEquals(a.source, "no_capacity");
  };
  waitsNoCapacity(view([child("e-1.1", "e-1")], [owner({ runtime: "working" })]));
  // holds a non-EPIC task besides the EPIC
  waitsNoCapacity(view([child("e-1.1", "e-1")], [owner({ activeTasks: 2 })]));
  // the child belongs to an EPIC another worker holds
  waitsNoCapacity(view([child("e-2.1", "e-2")], [owner()]));
  // not a PLAN's child: not in the queue at all (an epic a worker holds keeps its other children)
  assertEquals(decideDispatch(view([child("e-1.1", "e-1", { planned: false })], [owner()])), null);
  // the owner's bootstrap was never delivered
  waitsNoCapacity(view([child("e-1.1", "e-1")], [owner({ promptPending: true })]));
});

Deno.test("ownerMayTake: only a planned child while everything held is an EPIC of its chain", () => {
  const t = child("e-1.1", "e-1");
  assertEquals(ownerMayTake(t, [{ id: "e-1", type: "epic" }]), true);
  assertEquals(ownerMayTake(t, []), true);
  assertEquals(ownerMayTake(t, [{ id: "e-1", type: "epic" }, { id: "x-1" }]), false);
  assertEquals(ownerMayTake(t, [{ id: "e-9", type: "epic" }]), false);
  assertEquals(ownerMayTake({ ...t, planned: false }, [{ id: "e-1", type: "epic" }]), false);
});

async function setup(heldExtra: boolean) {
  const stateDir = await tempDir();
  await Deno.writeTextFile(
    `${stateDir}/dispatch-policy.json`,
    JSON.stringify({ maxWorkers: 1, cwd: "/work/project" }),
  );
  const registry = new SessionRegistry(`${stateDir}/sessions.json`);
  const runtime = new FakeRuntime(registry);
  const store = new FakeStore();
  const h = harness({
    stateDir,
    beadsDir: "/beads-fake",
    makeStore: (o) => store.forSession(o.session),
    runtime,
  });
  await registry.upsert({
    id: "w-3",
    runtime: "fake",
    handle: "h-w-3",
    cwd: "/w",
    env: {},
    model: "m",
    agent_definition: "",
    role: "worker",
    state: "waiting",
  });
  runtime.states.set("h-w-3", "idle");
  // the EPIC the worker owns, started; and the child its PLAN created
  store.add({
    id: "e-1",
    type: "epic",
    status: "InProgress",
    holder: "worker",
    assignee: "w-3",
  });
  store.add(child("e-1.1", "e-1"));
  store.parentOf.set("e-1.1", "e-1");
  if (heldExtra) store.add({ id: "t-9", status: "Hooked", holder: "worker", assignee: "w-3" });
  return { stateDir, store, h, runtime, dispose: () => Deno.remove(stateDir, { recursive: true }) };
}

Deno.test("end to end: next prints the owner dispatch, the line hands the child to the owner", async () => {
  const s = await setup(false);
  try {
    const r = await s.h.cli("next", "--as", "orchestrator", "--session", "orch");
    assertEquals(r.code, 0, r.errs.join("\n"));
    const action = lastJson(r.lines);
    assertEquals([action.kind, action.task, action.detail], ["DISPATCH", "e-1.1", "w-3"]);
    const line = action.commands[0];
    assert(!line.includes("--create"), line);
    const run = await s.h.exec(line);
    assertEquals(run.code, 0, run.errs.join("\n"));
    const c = s.store.tasks.get("e-1.1")!;
    assertEquals([c.status, c.assignee], ["Hooked", "w-3"]);
    assertEquals(s.runtime.created.length, 0); // no new session
  } finally {
    await s.dispose();
  }
});

Deno.test("end to end: the dispatch line is refused when the worker holds another task", async () => {
  const s = await setup(true);
  try {
    const run = await s.h.exec(
      `baton dispatch e-1.1 --to w-3 --state-dir ${s.stateDir} --beads-dir /beads-fake`,
    );
    assertEquals(run.code, 1);
    assert(run.errs.join("\n").includes("already has 2 active task(s)"), run.errs.join("\n"));
    assertEquals(s.store.tasks.get("e-1.1")!.assignee, "");
  } finally {
    await s.dispose();
  }
});
