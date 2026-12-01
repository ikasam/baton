// Regression tests for the two Codex findings of review 9:
// (1) a retried `baton dispatch` after a partly recorded handoff completes exactly the missing
//     records (L1 exec, L6, notify) and never applies the handoff twice;
// (2) the tick's orchestrator pass records the R6 stall origin of the orchestrator's CAN action.
import { assert, assertEquals } from "./deps.ts";
import type { Action } from "../src/core/actions.ts";
import { ActionLog, type StallEvent } from "../src/log/actions.ts";
import { type SessionRecord, SessionRegistry } from "../src/log/sessions.ts";
import { type AffectedDeps, notifyOrchestrators } from "../src/dispatch/notify.ts";
import { runDispatch, type RunDispatchDeps } from "../src/dispatch/run.ts";
import { epicDispatchWindow } from "../src/dispatch/view.ts";
import { tempDir } from "./scratch_db.ts";
import { FakeRuntime, FakeStore } from "./dispatch_support.ts";

const T0 = Date.UTC(2026, 11, 2, 10, 0, 0);
const DAY = 24 * 3_600_000;

type Step = "exec" | "l6" | "notify";

async function setup() {
  const stateDir = await tempDir();
  let tick = 0;
  const clock = () => new Date(T0 + 1000 * tick++);
  const registry = new SessionRegistry(`${stateDir}/sessions.json`);
  const runtime = new FakeRuntime(registry);
  const store = new FakeStore();
  const log = new ActionLog(`${stateDir}/actions.jsonl`, clock);
  const rec: SessionRecord = {
    id: "w-1",
    runtime: "fake",
    handle: "h-w-1",
    cwd: "/w",
    env: {},
    model: "sonnet",
    agent_definition: "",
    role: "worker",
    state: "starting",
  };
  await registry.upsert(rec);
  runtime.states.set("h-w-1", "idle");
  store.add({
    id: "t-1",
    chain: [{
      id: "e-1",
      type: "epic",
      status: "Open",
      holder: "none",
      assignee: "",
      labels: [],
    }],
  });
  let failAt: Step | undefined;
  const boom = (s: Step) => {
    if (failAt === s) {
      failAt = undefined;
      throw new Error(`injected ${s} failure`);
    }
  };
  const loggedExec = new Proxy(log, {
    get(t, p) {
      const v = Reflect.get(t, p, t);
      if (p === "exec") {
        return (e: Parameters<ActionLog["exec"]>[0]) => {
          if (e.command.startsWith("dispatch ")) boom("exec");
          return t.exec(e);
        };
      }
      return typeof v === "function" ? v.bind(t) : v;
    },
  }) as ActionLog;
  const reg = {
    get: (id: string) => registry.get(id),
    upsert: (r: SessionRecord) => {
      if (r.state === "working") boom("l6");
      return registry.upsert(r);
    },
  };
  const origNotify = runtime.notify.bind(runtime);
  runtime.notify = (h: string) => {
    boom("notify");
    return origNotify(h);
  };
  const deps: RunDispatchDeps = {
    stateDir,
    beadsDir: "/beads-fake",
    runtime,
    log: loggedExec,
    newId: (() => {
      let n = 0;
      return () => `id-${++n}`;
    })(),
    clock,
    registry: reg,
    makeStore: (s) => store.forSession(s),
    readStop: () => Promise.resolve(undefined),
    writeFile: () => Promise.resolve(),
  };
  const dispatch = () => runDispatch(deps, { task: "t-1", to: "w-1", bootstrap: "bootstrap" });
  return {
    stateDir,
    store,
    runtime,
    registry,
    log,
    dispatch,
    failOnce: (s: Step) => {
      failAt = s;
    },
    dispose: () => Deno.remove(stateDir, { recursive: true }),
  };
}

for (const step of ["exec", "l6", "notify"] as const) {
  Deno.test(`fix43 (1): a failure at ${step} after the handoff is completed by one retry`, async () => {
    const s = await setup();
    try {
      s.failOnce(step);
      const first = await s.dispatch();
      assertEquals(first.code, step === "notify" ? 0 : 1, first.err.join("\n"));
      assertEquals(s.store.tasks.get("t-1")!.assignee, "w-1", "the handoff is applied");

      const retry = await s.dispatch();
      assertEquals(retry.code, 0, retry.err.join("\n"));
      const events = await s.log.events();
      const win = epicDispatchWindow(events, new Date(T0 + 3_600_000), DAY);
      assertEquals(win.counts["e-1"], 1, "the EPIC window counts the dispatch exactly once");
      assertEquals((await s.registry.get("w-1"))!.state, "working");
      assertEquals(s.runtime.notifies, ["h-w-1"], "the worker is notified once");

      // fully recorded now: a third run changes nothing
      const again = await s.dispatch();
      assertEquals(again.code, 0, again.err.join("\n"));
      assert(again.out[0].includes("nothing to do"), again.out.join("\n"));
      const win2 = epicDispatchWindow(await s.log.events(), new Date(T0 + 3_600_000), DAY);
      assertEquals(win2.counts["e-1"], 1);
      assertEquals(s.runtime.notifies.length, 1);
    } finally {
      await s.dispose();
    }
  });
}

Deno.test("fix43 (1): a clean dispatch recorded in full is a no-op on retry", async () => {
  const s = await setup();
  try {
    assertEquals((await s.dispatch()).code, 0);
    const again = await s.dispatch();
    assertEquals(again.code, 0);
    assert(again.out[0].includes("nothing to do"), again.out.join("\n"));
    assertEquals(
      epicDispatchWindow(await s.log.events(), new Date(T0 + 3_600_000), DAY).counts["e-1"],
      1,
    );
    assertEquals(s.runtime.notifies.length, 1);
  } finally {
    await s.dispose();
  }
});

for (const state of ["stopped", "retired", "retiring"] as const) {
  Deno.test(`fix43 (1): recovery never resets a worker that became ${state}`, async () => {
    const s = await setup();
    try {
      s.failOnce("l6");
      assertEquals((await s.dispatch()).code, 1);
      const rec = (await s.registry.get("w-1"))!;
      await s.registry.upsert({ ...rec, state });
      const retry = await s.dispatch();
      assertEquals(retry.code, 0, retry.err.join("\n"));
      assertEquals((await s.registry.get("w-1"))!.state, state, "the lifecycle state is kept");
      assertEquals(s.runtime.notifies, [], "a stopped worker is not woken");
      assert(retry.out.some((l) => l.includes(`session is ${state}`)), retry.out.join("\n"));
      // the missing exec was still recorded, exactly once
      assertEquals(
        epicDispatchWindow(await s.log.events(), new Date(T0 + 3_600_000), DAY).counts["e-1"],
        1,
      );
    } finally {
      await s.dispose();
    }
  });
}

// ---- (2) the orchestrator's stall origin ------------------------------------------------

async function orchSetup(kind: "DISPATCH" | "RECEIVE" = "DISPATCH") {
  const stateDir = await tempDir();
  let now = T0;
  const clock = () => new Date(now);
  const registry = new SessionRegistry(`${stateDir}/sessions.json`);
  const runtime = new FakeRuntime(registry);
  await registry.upsert({
    id: "orch",
    runtime: "fake",
    handle: "h-orch",
    cwd: "/w",
    env: {},
    model: "opus",
    agent_definition: "",
    role: "orchestrator",
    state: "working",
  });
  runtime.states.set("h-orch", "idle");
  const log = new ActionLog(`${stateDir}/actions.jsonl`, clock);
  const action =
    (kind === "DISPATCH"
      ? { kind, target: "t-1", to: "w-1", commands: ["baton dispatch t-1 --to w-1"], accepts: [] }
      : { kind, commands: ["baton receive"], accepts: [] }) as unknown as Action;
  const deps: AffectedDeps = {
    runtime,
    log,
    newId: (() => {
      let n = 0;
      return () => `d-${++n}`;
    })(),
    clock,
    sessions: registry,
    makeStore: () => new FakeStore().forSession("orch"),
    readStop: () => Promise.resolve(undefined),
    orchestratorDecision: () => Promise.resolve({ action, input: { q: 1 } }),
  };
  const stalls = async () =>
    (await log.events()).filter((e): e is StallEvent => e.type === "stall");
  return {
    log,
    deps,
    stalls,
    at: (min: number) => {
      now = T0 + min * 60_000;
    },
    dispose: () => Deno.remove(stateDir, { recursive: true }),
    kind,
  };
}

Deno.test("fix43 (2): a notified orchestrator that answers 5 minutes later has a 5 minute stall", async () => {
  const s = await orchSetup();
  try {
    s.at(0);
    const r = await notifyOrchestrators(s.deps);
    assertEquals(r[0].outcome, "notified");
    const [open] = await s.stalls();
    assertEquals([open.phase, open.since], ["open", new Date(T0).toISOString()]);
    // the same pass again records no second origin
    s.at(1);
    await notifyOrchestrators(s.deps);
    assertEquals((await s.stalls()).length, 1);

    // the orchestrator answers (`next` issues the action, it starts) at t0 + 5 min
    s.at(5);
    const rec = await s.log.issue({
      id: "A1",
      role: "orchestrator",
      session: "orch",
      task: "t-1",
      kind: "DISPATCH",
      commands: ["baton dispatch t-1 --to w-1"],
      accepts: [],
      input: {},
    });
    await s.log.started(rec.id);
    s.at(6);
    await notifyOrchestrators(s.deps);
    const all = await s.stalls();
    assertEquals(all.length, 2);
    const close = all[1];
    assertEquals([close.phase, close.resolved, close.action], ["close", "started", "A1"]);
    assertEquals(Date.parse(close.started_at!) - Date.parse(close.since), 5 * 60_000);
  } finally {
    await s.dispose();
  }
});

Deno.test("fix43 (2): an orchestrator that never answers keeps one open stall origin", async () => {
  const s = await orchSetup();
  try {
    for (const min of [0, 10, 20, 30]) {
      s.at(min);
      await notifyOrchestrators(s.deps);
    }
    const all = await s.stalls();
    assertEquals(all.length, 1);
    assertEquals([all[0].phase, all[0].since], ["open", new Date(T0).toISOString()]);
  } finally {
    await s.dispose();
  }
});

Deno.test("fix43 (2): a RECEIVE the orchestrator has not taken up is a stall origin too", async () => {
  const s = await orchSetup("RECEIVE");
  try {
    s.at(0);
    await notifyOrchestrators(s.deps);
    const all = await s.stalls();
    assertEquals(all.length, 1);
    assertEquals(all[0].phase, "open");
  } finally {
    await s.dispose();
  }
});
