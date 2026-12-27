// Regression tests for review 5: the bootstrap prompt result, target validation in both modes,
// notify robustness and retry, the sliding EPIC window, the five-hour limit as a policy value and
// the children of a parked EPIC.
import { assert, assertEquals } from "./deps.ts";
import { ActionLog } from "../src/log/actions.ts";
import { type SessionRecord, SessionRegistry } from "../src/log/sessions.ts";
import type { Action } from "../src/core/actions.ts";
import type { TaskStore } from "../src/store/port.ts";
import { decideDispatch, ineligibleReason } from "../src/dispatch/decide.ts";
import { type AffectedDeps, notifyAffected, notifyOrchestrators } from "../src/dispatch/notify.ts";
import { epicDispatchWindow } from "../src/dispatch/view.ts";
import {
  DEFAULT_DISPATCH_POLICY,
  type DispatchTask,
  type DispatchView,
} from "../src/dispatch/types.ts";
import { tempDir } from "./scratch_db.ts";
import { FakeRuntime, FakeStore, harness, lastJson } from "./dispatch_support.ts";

async function setup() {
  const stateDir = await tempDir();
  const registry = new SessionRegistry(`${stateDir}/sessions.json`);
  const runtime = new FakeRuntime(registry);
  const store = new FakeStore();
  const h = harness({
    stateDir,
    beadsDir: "/beads-fake",
    makeStore: (o) => store.forSession(o.session),
    runtime,
  });
  const log = new ActionLog(`${stateDir}/actions.jsonl`, h.ctx.clock);
  const next = async () => {
    const r = await h.cli("next", "--as", "orchestrator", "--session", "orch");
    assertEquals(r.code, 0, r.errs.join("\n"));
    return { ...r, action: lastJson(r.lines) };
  };
  const dispose = () => Deno.remove(stateDir, { recursive: true });
  return { stateDir, registry, runtime, store, h, log, next, dispose };
}

const rec = (
  id: string,
  role: string,
  state: SessionRecord["state"] = "working",
): SessionRecord => ({
  id,
  runtime: "fake",
  handle: `h-${id}`,
  cwd: "/w",
  env: {},
  model: "m",
  agent_definition: "",
  role,
  state,
});

// ---- (1) the bootstrap prompt result ---------------------------------------------

for (const bad of ["busy_timeout", "dialog", "gone"] as const) {
  Deno.test(`fix37 (1): a create whose prompt is ${bad} is not ok; the task stays unassigned and a re-run delivers it`, async () => {
    const s = await setup();
    try {
      s.store.add({ id: "t-1" });
      const n = await s.next();
      s.runtime.promptResult = bad;
      const r = await s.h.exec(n.action.commands[0]);
      assertEquals(r.code, 1);
      assert(!r.lines.some((l) => l.startsWith("ok:")), r.lines.join("\n"));
      const err = r.errs.join("\n");
      assert(err.includes("not delivered") && err.includes(bad) && err.includes("unassigned"), err);
      assertEquals(s.store.tasks.get("t-1")!.assignee, "");
      assertEquals(s.runtime.notifies, [], "no notify without a handoff");
      // the session stays registered, as `planned` (prompt pending)
      assertEquals([(await s.registry.get("w-1"))?.role, (await s.registry.get("w-1"))?.state], [
        "worker",
        "planned",
      ]);
      const ex = (await s.log.events()).filter((e) =>
        e.type === "exec" && e.command.startsWith("dispatch ")
      );
      assert(ex.length === 1 && ex[0].type === "exec" && !ex[0].ok, JSON.stringify(ex));
      assertEquals((await s.log.events()).filter((e) => e.type === "delivery").length, 0);

      // the same line, once the prompt can be delivered, hands the task over
      s.runtime.promptResult = "delivered";
      const again = await s.h.exec(n.action.commands[0]);
      assertEquals(again.code, 0, again.errs.join("\n"));
      assertEquals(s.store.tasks.get("t-1")!.assignee, "w-1");
      assertEquals(s.runtime.created.length, 2, "the adapter's create re-delivers the prompt");
    } finally {
      await s.dispose();
    }
  });
}

Deno.test("fix37 (1): a planned worker is reused only through the --create line", async () => {
  const s = await setup();
  try {
    await s.registry.upsert(rec("w-1", "worker", "planned"));
    s.runtime.states.set("h-w-1", "idle");
    s.store.add({ id: "t-1" });
    const n = await s.next();
    assertEquals(n.action.detail, "w-1");
    assert(n.action.commands[0].includes("--to w-1 --create --model sonnet"), n.action.commands[0]);
  } finally {
    await s.dispose();
  }
});

Deno.test("fix37: plain reuse of a planned worker (no --create) is refused and writes nothing", async () => {
  const s = await setup();
  try {
    await s.registry.upsert(rec("w-1", "worker", "planned"));
    s.runtime.states.set("h-w-1", "idle");
    s.store.add({ id: "t-1" });
    const n = await s.next();
    // the same line without the bootstrap-delivering --create/--model/--cwd part
    const plain = n.action.commands[0].replace(/ --create --model \S+ --cwd \S+/, "");
    assert(!plain.includes("--create"), plain);
    const r = await s.h.exec(plain);
    assertEquals(r.code, 1);
    assertEquals((await s.registry.get("w-1"))?.state, "planned");
  } finally {
    await s.dispose();
  }
});

Deno.test("fix37 (1): the first prompt of a created worker carries its session, state and beads dirs", async () => {
  const s = await setup();
  try {
    s.store.add({ id: "t-1" });
    const n = await s.next();
    assertEquals((await s.h.exec(n.action.commands[0])).code, 0);
    const text = s.runtime.promptTexts.get("w-1")!;
    assertEquals(
      text,
      `baton next --as worker --session w-1 --state-dir '${s.stateDir}' --beads-dir '/beads-fake'\n`,
    );
  } finally {
    await s.dispose();
  }
});

// ---- (2) the target, validated in both modes -----------------------------------------

Deno.test("fix37 (2): a target that is busy, foreign, reserved or unsafe is refused in both modes", async () => {
  const s = await setup();
  try {
    s.store.add({ id: "t-1" });
    await s.registry.upsert(rec("w-1", "worker"));
    await s.registry.upsert(rec("w-2", "worker"));
    await s.registry.upsert(rec("orch", "orchestrator"));
    s.runtime.states.set("h-w-1", "working");
    s.runtime.states.set("h-w-2", "idle");
    s.store.add({ id: "t-busy", status: "InProgress", assignee: "w-2", holder: "worker" });
    s.runtime.states.set("h-orch", "idle");
    const create = ["--create", "--model", "sonnet", "--cwd", "/w"];
    const attempts: [string, string[]][] = [
      ["w-1", create], // working
      ["w-1", []],
      ["w-2", create], // idle but holds an active task
      ["w-2", []],
      ["user", create],
      ["orchestrator", create],
      ["orch", []], // a registered non-worker
      ["orch", create],
      ["w-9", []], // not registered
    ];
    for (const [to, extra] of attempts) {
      const r = await s.h.cli("dispatch", "t-1", "--to", to, ...extra);
      assertEquals(r.code, 1, `${to} ${extra.join(" ")}`);
    }
    assertEquals(s.runtime.created, []);
    assertEquals(s.store.tasks.get("t-1")!.assignee, "");
    assertEquals(await s.log.events(), [], "nothing was written to L1");
    // a task id outside the pattern is refused before anything is read
    for (const id of ["t 1", "-t", "t;rm", "t'1"]) {
      const r = await s.h.cli("dispatch", id, "--to", "w-3", ...create);
      assert(r.code !== 0, id); // 1: refused by dispatch; 2: read as an option by the parser
    }
    assertEquals(s.runtime.created, []);
    // an idle worker without a task is accepted, with and without --create
    s.runtime.states.set("h-w-1", "idle");
    assertEquals((await s.h.cli("dispatch", "t-1", "--to", "w-1", ...create)).code, 0);
    assertEquals(s.store.tasks.get("t-1")!.assignee, "w-1");
  } finally {
    await s.dispose();
  }
});

Deno.test("fix37 (2): printed ids are shell-safe and an unsafe worker id is never printed", () => {
  const task = (id: string): DispatchTask => ({
    id,
    title: id,
    type: "task",
    status: "Open",
    holder: "none",
    assignee: "",
    labels: [],
    openBlockers: [],
    chain: [],
  });
  const view = (queue: DispatchTask[], workers: DispatchView["workers"]): DispatchView => ({
    queue,
    workers,
    usage: { known: false, reason: "t" },
    policy: { ...DEFAULT_DISPATCH_POLICY, cwd: "/work" },
    epicDispatches: {},
  });
  assertEquals(ineligibleReason(task("t 1"))?.includes("not safe"), true);
  assertEquals(ineligibleReason(task("-x")) !== undefined, true);
  assertEquals(decideDispatch(view([task("t 1")], [])), null);
  const a = decideDispatch(view([task("t-1")], [
    { id: "w 1", runtime: "idle", activeTasks: 0 },
    { id: "w-2", runtime: "idle", activeTasks: 0 },
  ]));
  assertEquals(a?.kind === "DISPATCH" && a.to, "w-2");
});

// ---- (3) notify ----------------------------------------------------------------------

function notifyFixture(clockMs: { t: number }, log: ActionLog) {
  const notified: string[] = [];
  const states = new Map<string, string>();
  const decisionCalls: string[] = [];
  const records = new Map<string, SessionRecord>();
  let throwFor: string | undefined;
  const deps: AffectedDeps = {
    runtime: {
      notify: (h) => {
        notified.push(h);
        return Promise.resolve("delivered");
      },
      state: (h) => Promise.resolve((states.get(h) ?? "idle") as "idle"),
    },
    log,
    newId: (() => {
      let i = 0;
      return () => `n-${++i}`;
    })(),
    clock: () => new Date(clockMs.t),
    sessions: { list: () => Promise.resolve([...records.values()]) },
    makeStore: () => ({ getDispatchTask: () => Promise.resolve(null) }) as unknown as TaskStore,
    readStop: () => Promise.resolve(undefined),
    orchestratorDecision: (s) => {
      decisionCalls.push(s);
      if (s === throwFor) return Promise.reject(new Error("boom"));
      const action: Action = {
        kind: "DISPATCH",
        target: "t-1",
        to: "w-1",
        commands: ["baton dispatch t-1 --to w-1"],
        accepts: ["ok", "failed"],
      };
      return Promise.resolve({ action, input: { s } });
    },
  };
  return {
    deps,
    notified,
    states,
    decisionCalls,
    records,
    failFor: (s: string | undefined) => throwFor = s,
  };
}

Deno.test("fix37 (3): one owner failing does not skip the rest; stopped and retired are skipped", async () => {
  const dir = await tempDir();
  try {
    const clock = { t: Date.UTC(2026, 11, 2, 10) };
    const log = new ActionLog(`${dir}/a.jsonl`, () => new Date(clock.t));
    const f = notifyFixture(clock, log);
    for (const r of [rec("o1", "orchestrator", "waiting"), rec("o2", "orchestrator", "waiting")]) {
      f.records.set(r.id, r);
    }
    f.records.set("o3", rec("o3", "orchestrator", "stopped"));
    f.records.set("o4", rec("o4", "orchestrator", "retired"));
    f.failFor("o1");
    const res = await notifyAffected(f.deps, "t-9", "w-1");
    assertEquals(res.map((r) => [r.session, r.outcome]), [["o1", "failed"], ["o2", "notified"]]);
    assertEquals(f.notified, ["h-o2"]);
    assert(!f.decisionCalls.includes("o3") && !f.decisionCalls.includes("o4"), "gone: no next run");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("fix37 (3): an orchestrator's unanswered DISPATCH is re-notified in a bounded retry", async () => {
  const dir = await tempDir();
  try {
    const clock = { t: Date.UTC(2026, 11, 2, 10) };
    const log = new ActionLog(`${dir}/a.jsonl`, () => new Date(clock.t));
    const f = notifyFixture(clock, log);
    f.records.set("o1", rec("o1", "orchestrator", "waiting"));
    const pass = async () => (await notifyOrchestrators(f.deps))[0].outcome;
    assertEquals(await pass(), "notified");
    clock.t += 60_000;
    assertEquals(await pass(), "already_notified", "inside the retry window");
    clock.t += 11 * 60_000;
    assertEquals(await pass(), "notified", "window passed, still unanswered");
    assertEquals(f.notified.length, 2);
    // answered: the session started an action after the last notify
    clock.t += 1000;
    await log.issue({
      id: "x-1",
      role: "orchestrator",
      session: "o1",
      kind: "DISPATCH",
      commands: [],
      accepts: [],
      input: null,
    });
    await log.started("x-1");
    clock.t += 11 * 60_000;
    assertEquals(await pass(), "already_notified", "an answered notify is not repeated");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("fix37 (3): the orchestrator retry is capped", async () => {
  const dir = await tempDir();
  try {
    const clock = { t: Date.UTC(2026, 11, 2, 10) };
    const log = new ActionLog(`${dir}/a.jsonl`, () => new Date(clock.t));
    const f = notifyFixture(clock, log);
    f.records.set("o1", rec("o1", "orchestrator", "waiting"));
    for (let i = 0; i < 12; i++) {
      await notifyOrchestrators(f.deps);
      clock.t += 11 * 60_000;
    }
    assertEquals(f.notified.length, 4, "the first notify plus at most 3 repeats");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

// ---- (3) EPIC window and five-hour limit ---------------------------------------------------

Deno.test("fix37 (3): the EPIC count slides with a window and says when it can change", () => {
  const now = new Date("2026-12-02T12:00:00Z");
  const ex = (at: string, epic: string) => ({
    type: "exec" as const,
    id: null,
    session: "w",
    command: "dispatch t --to w",
    at,
    ok: true,
    detail: `epic=${epic}`,
  });
  const w = epicDispatchWindow(
    [
      ex("2026-12-01T01:00:00Z", "e"), // 35 h old: outside a 24 h window
      ex("2026-12-01T20:00:00Z", "e"),
      ex("2026-12-02T09:00:00Z", "e"),
      { ...ex("2026-12-02T09:30:00Z", "e"), ok: false },
    ],
    now,
    24 * 3_600_000,
  );
  assertEquals(w.counts, { e: 2 });
  assertEquals(w.resetAt, { e: "2026-12-02T20:00:00.000Z" });
});

/** An EPIC `t-e` in the queue's chain of `t-e.1`, with three dispatches recorded for it. */
async function epicAtLimit(s: Awaited<ReturnType<typeof setup>>) {
  const epic = { id: "t-e", type: "epic", status: "InProgress" as const };
  s.store.add(epic);
  s.store.add({
    id: "t-e.1",
    chain: [{ ...epic, holder: "none" as const, assignee: "", labels: [] }],
  });
  for (let i = 0; i < 3; i++) {
    await s.log.exec({
      id: null,
      session: `w-${i}`,
      command: `dispatch t-x${i} --to w-${i}`,
      ok: true,
      detail: "epic=t-e",
    });
  }
}

const writePolicy = (stateDir: string, policy: unknown) =>
  Deno.writeTextFile(`${stateDir}/dispatch-policy.json`, JSON.stringify(policy));

Deno.test("fix37 (3): CLI: a container EPIC's limit prints its reset time and an old dispatch no longer counts", async () => {
  const s = await setup();
  try {
    await epicAtLimit(s);
    await writePolicy(s.stateDir, { containerEpics: ["t-e"] });
    const w = await s.next();
    assertEquals([w.action.kind, w.action.detail], ["WAIT", "epic_dispatch_limit"]);
    assert(
      w.lines.some((l) => l.includes("leaves the window at 2026-12-03T10:")),
      w.lines.join("\n"),
    );
    // a window shorter than the clock step: the three dispatches are already outside it
    await writePolicy(s.stateDir, { containerEpics: ["t-e"], epicWindowHours: 0.0001 });
    const d = await s.next();
    assertEquals([d.action.kind, d.action.task], ["DISPATCH", "t-e.1"]);
  } finally {
    await s.dispose();
  }
});

Deno.test("R11(3): CLI: an unlisted, worker-held or badly listed EPIC is limited for life, with no reset time", async () => {
  const s = await setup();
  try {
    await epicAtLimit(s);
    // the window is far shorter than the clock step: only a container EPIC would be freed
    const window = { epicWindowHours: 0.0001 };
    const strict: [string, unknown][] = [
      ["not listed", window],
      ["not an array", { ...window, containerEpics: "t-e" }],
      ["a bad id in the list", { ...window, containerEpics: ["t-e", "a b"] }],
      ["a non-string in the list", { ...window, containerEpics: ["t-e", 1] }],
    ];
    const refused = async (why: string) => {
      const w = await s.next();
      assertEquals([w.action.kind, w.action.detail], ["WAIT", "epic_dispatch_limit"], why);
      const text = w.lines.join("\n");
      assert(text.includes("EPIC t-e has 3 dispatch/PLAN actions over its whole life"), text);
      assert(!text.includes("leaves the window"), text);
      assert(!text.includes("You will be woken"), text);
      const r = await s.h.cli("dispatch", "t-e.1", "--to", "w-9", "--create");
      assertEquals(r.code, 1, why);
      assert(r.errs.join("\n").includes("over its whole life"), r.errs.join("\n"));
    };
    for (const [why, policy] of strict) {
      await writePolicy(s.stateDir, policy);
      await refused(why);
    }
    // listed, but a worker planned it once: treated as not listed
    await writePolicy(s.stateDir, { ...window, containerEpics: ["t-e"] });
    await s.log.exec({ id: null, session: "w-0", command: "plan t-e intent", ok: true });
    const w = await s.next();
    assertEquals([w.action.kind, w.action.detail], ["WAIT", "epic_dispatch_limit"]);
    assert(w.lines.join("\n").includes("EPIC t-e has 4 dispatch/PLAN actions"));
    assert(w.lines.join("\n").includes("so it is not a container"), w.lines.join("\n"));
  } finally {
    await s.dispose();
  }
});

Deno.test("R11(3): CLI: next never dispatches a listed container EPIC itself", async () => {
  const s = await setup();
  try {
    s.store.add({ id: "t-e", type: "epic" });
    await writePolicy(s.stateDir, { containerEpics: ["t-e"] });
    const w = await s.next();
    assertEquals(w.action.kind, "WAIT");
    await writePolicy(s.stateDir, {});
    const d = await s.next();
    assertEquals([d.action.kind, d.action.task], ["DISPATCH", "t-e"]);
  } finally {
    await s.dispose();
  }
});

Deno.test("fix37 (3): the five-hour limit is a policy value", () => {
  const t: DispatchTask = {
    id: "t-1",
    title: "t",
    type: "task",
    status: "Open",
    holder: "none",
    assignee: "",
    labels: [],
    openBlockers: [],
    chain: [],
  };
  const view = (limit: number): DispatchView => ({
    queue: [t],
    workers: [{ id: "w-1", runtime: "idle", activeTasks: 0 }],
    usage: { known: true, weekShare: 0.1, fiveHourShare: 0.5, observedAt: "x" },
    policy: { ...DEFAULT_DISPATCH_POLICY, fiveHourLimit: limit },
    epicDispatches: {},
  });
  assertEquals(decideDispatch(view(0.95))?.kind, "DISPATCH");
  const w = decideDispatch(view(0.4));
  assertEquals(w?.kind === "WAIT" && w.source, "usage_throttled");
  assertEquals(DEFAULT_DISPATCH_POLICY.fiveHourLimit, 0.95);
});

// ---- (4) children of a parked EPIC -----------------------------------------------------------

Deno.test("fix37 (4): the children of an EPIC its owner parked are not dispatchable", async () => {
  const s = await setup();
  try {
    const epic = { id: "t-e", type: "epic", status: "Deferred" as const };
    s.store.add(epic);
    s.store.add({
      id: "t-e.1",
      chain: [{ ...epic, holder: "none" as const, assignee: "", labels: [] }],
    });
    s.store.wakeTo.set("t-e", "AgentA");
    const w = await s.next();
    assertEquals(w.action.kind, "WAIT", "parked for a worker: the child is held back");
    // not parked: the same child is dispatched
    s.store.wakeTo.delete("t-e");
    const d = await s.next();
    assertEquals([d.action.kind, d.action.task], ["DISPATCH", "t-e.1"]);
    // the guard also holds when the line is run by hand
    s.store.wakeTo.set("t-e", "User");
    const r = await s.h.exec(d.action.commands[0]);
    assertEquals(r.code, 1);
    assert(r.errs.join("\n").includes("parked"), r.errs.join("\n"));
    assertEquals(s.store.tasks.get("t-e.1")!.assignee, "");
  } finally {
    await s.dispose();
  }
});
