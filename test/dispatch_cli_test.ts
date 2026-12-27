// `baton next --as orchestrator`, `baton dispatch` and notify-and-pull against a fake runtime and
// an in-memory store: ordering of writes, idempotence, failure handling, notify rules.
import { assert, assertEquals } from "./deps.ts";
import { ActionLog } from "../src/log/actions.ts";
import { SessionRegistry } from "../src/log/sessions.ts";
import { textHash } from "../src/audit/hash.ts";
import { NOTIFY_PROMPT } from "../src/runtime/port.ts";
import { tempDir } from "./scratch_db.ts";
import { FakeRuntime, FakeStore, harness, lastJson } from "./dispatch_support.ts";

async function setup(opts: { runtime?: boolean } = {}) {
  const stateDir = await tempDir();
  const registry = new SessionRegistry(`${stateDir}/sessions.json`);
  const runtime = new FakeRuntime(registry);
  const store = new FakeStore();
  const h = harness({
    stateDir,
    beadsDir: "/beads-fake",
    makeStore: (o) => store.forSession(o.session),
    runtime: opts.runtime === false ? undefined : runtime,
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

const deliveries = async (log: ActionLog, channel: string) =>
  (await log.events()).filter((e) => e.type === "delivery" && e.channel === channel);

Deno.test("dispatch cli: next prints DISPATCH; the line creates, hands off, records L6/L1 and notifies once", async () => {
  const s = await setup();
  try {
    s.store.add({ id: "t-1" });
    const n = await s.next();
    assertEquals([n.action.kind, n.action.task, n.action.detail], ["DISPATCH", "t-1", "w-1"]);
    assert(n.lines.some((l) => l.startsWith("usage: unknown")), "unknown usage is reported");
    const line = n.action.commands[0];
    assert(
      line.startsWith("baton dispatch t-1 --to w-1 --create --model sonnet --cwd /work/project "),
      line,
    );
    assert(line.includes("--state-dir") && line.includes("--beads-dir"), line);
    // `next` is idempotent while the action is open
    assertEquals((await s.next()).action.id, n.action.id);

    const r = await s.h.exec(line);
    assertEquals(r.code, 0, r.errs.join("\n"));
    const t = s.store.tasks.get("t-1")!;
    assertEquals([t.status, t.assignee], ["Hooked", "w-1"]);
    // (a) the session was created through the injected runtime with the L6 registry
    assertEquals(s.runtime.created.map((c) => [c.id, c.model, c.role, c.cwd]), [
      ["w-1", "sonnet", "worker", "/work/project"],
    ]);
    const rec = await s.registry.get("w-1");
    assertEquals([rec?.role, rec?.state], ["worker", "working"]);
    // (c) L1: a dispatch exec under the open action, which is marked started
    const ev = await s.log.events();
    const exec = ev.filter((e) => e.type === "exec" && e.command.startsWith("dispatch "));
    assertEquals(exec.length, 1);
    assert(exec[0].type === "exec" && exec[0].ok && exec[0].id === n.action.id);
    assert((await s.log.actions()).get(n.action.id)?.started_at);
    // (d) exactly one notify, with the fixed prompt hash and the worker's input snapshot
    assertEquals(s.runtime.notifies, ["h-w-1"]);
    const notifies = await deliveries(s.log, "notify");
    assertEquals(notifies.length, 1);
    const d = notifies[0];
    assert(d.type === "delivery");
    assertEquals(d.text_hash, await textHash(NOTIFY_PROMPT));
    assertEquals(d.session, "w-1");
    assert(d.input !== undefined && d.decision_key);
    // the bootstrap prompt is a recorded baton delivery too, not content in the notify
    assertEquals((await deliveries(s.log, "dispatch")).length, 1);

    // the open DISPATCH is superseded once the task left the queue; the next decision is WAIT
    assertEquals((await s.h.exec(n.action.done!.replace("<value>", "ok"))).code, 0);
    const w = await s.next();
    assertEquals([w.action.kind, w.action.detail], ["WAIT", "none"]);
    // a WAIT notifies nobody
    assertEquals(s.runtime.notifies.length, 1);
  } finally {
    await s.dispose();
  }
});

Deno.test("dispatch cli: an unfinished DISPATCH whose task was taken is superseded, not re-printed", async () => {
  const s = await setup();
  try {
    s.store.add({ id: "t-1" });
    const n = await s.next();
    s.store.tasks.get("t-1")!.assignee = "someone";
    s.store.tasks.get("t-1")!.holder = "worker";
    s.store.tasks.get("t-1")!.status = "Hooked";
    const w = await s.next();
    assertEquals(w.action.kind, "WAIT");
    assertEquals((await s.log.actions()).get(n.action.id)?.result, "superseded");
  } finally {
    await s.dispose();
  }
});

Deno.test("dispatch cli: a stale line is refused with nothing written", async () => {
  const s = await setup();
  try {
    s.store.add({ id: "t-gate", type: "gate" });
    s.store.add({ id: "t-reply", labels: ["needs-reply"] });
    s.store.add({ id: "t-done", status: "Closed" });
    for (const id of ["t-gate", "t-reply", "t-done", "t-missing"]) {
      const r = await s.h.cli(
        "dispatch",
        id,
        "--to",
        "w-1",
        "--create",
        "--model",
        "sonnet",
        "--cwd",
        "/w",
      );
      assertEquals(r.code, 1, id);
      assert(r.errs.join("\n").includes(id), r.errs.join("\n"));
    }
    assertEquals(s.runtime.created, []);
    assertEquals(await s.log.events(), [], "nothing was written to L1");
    // dispatching to a session that is not a registered worker is refused too
    s.store.add({ id: "t-1" });
    assertEquals((await s.h.cli("dispatch", "t-1", "--to", "w-9")).code, 1);
    assertEquals(s.store.tasks.get("t-1")!.status, "Open");
  } finally {
    await s.dispose();
  }
});

Deno.test("dispatch cli: a handoff that fails after create leaves the session registered and idle", async () => {
  const s = await setup();
  try {
    s.store.add({ id: "t-1" });
    const n = await s.next();
    // the task is taken between `next` and the line (guarded write loses)
    const apply = s.store.forSession("w-1").apply;
    const orig = s.store.forSession.bind(s.store);
    s.store.forSession = (session) => ({
      ...orig(session),
      apply: (id, a, o) =>
        a.name === "handoff"
          ? Promise.resolve({ ok: false, reason: "changed concurrently; nothing was written" })
          : apply(id, a, o),
    });
    const r = await s.h.exec(n.action.commands[0]);
    assertEquals(r.code, 1);
    assert(r.errs.join("\n").includes("stays registered and idle"), r.errs.join("\n"));
    assertEquals((await s.registry.get("w-1"))?.role, "worker");
    assertEquals(s.store.tasks.get("t-1")!.assignee, "");
    assertEquals(s.runtime.notifies, [], "no notify without a handoff");
    const ex = (await s.log.events()).filter((e) =>
      e.type === "exec" && e.command.startsWith("dispatch ")
    );
    assert(ex.length === 1 && ex[0].type === "exec" && !ex[0].ok, JSON.stringify(ex));
  } finally {
    await s.dispose();
  }
});

Deno.test("dispatch cli: a failed create writes nothing else; a retry of a done handoff is a no-op", async () => {
  const s = await setup();
  try {
    s.store.add({ id: "t-1" });
    s.runtime.failCreate = true;
    const n = await s.next();
    const bad = await s.h.exec(n.action.commands[0]);
    assertEquals(bad.code, 1);
    assertEquals(s.store.tasks.get("t-1")!.assignee, "");
    s.runtime.failCreate = false;
    assertEquals((await s.h.exec(n.action.commands[0])).code, 0);
    assertEquals(s.runtime.notifies.length, 1);
    const again = await s.h.exec(n.action.commands[0]);
    assertEquals(again.code, 0);
    assert(again.lines.join("\n").includes("already handed"), again.lines.join("\n"));
    assertEquals(s.runtime.notifies.length, 1, "a no-op writes and notifies nothing");
    assertEquals(s.runtime.created.length, 1);
  } finally {
    await s.dispose();
  }
});

Deno.test("dispatch cli: a notify to a busy session is skipped, logged and left for tick", async () => {
  const s = await setup();
  try {
    s.runtime.createdState = "working"; // e.g. still starting up
    s.store.add({ id: "t-1" });
    const n = await s.next();
    const r = await s.h.exec(n.action.commands[0]);
    assertEquals(r.code, 0, "a skipped notify never fails the dispatch");
    assertEquals(s.runtime.notifies, []);
    assert(r.lines.some((l) => l.includes("skipped")), r.lines.join("\n"));
    assertEquals((await deliveries(s.log, "notify")).length, 0);
    const skipped = (await s.log.events()).filter((e) =>
      e.type === "exec" && e.command === "notify w-1"
    );
    assertEquals(skipped.length, 1);
    // the session becomes idle: `baton tick` notifies it, once
    s.runtime.states.set("h-w-1", "idle");
    const t1 = await s.h.cli("tick", "--claude-dir", `${s.stateDir}/claude`);
    assertEquals(t1.code, 0, t1.errs.join("\n"));
    assertEquals(s.runtime.notifies, ["h-w-1"]);
    await s.h.cli("tick", "--claude-dir", `${s.stateDir}/claude`);
    assertEquals(s.runtime.notifies.length, 1, "the same pending decision is not notified twice");
  } finally {
    await s.dispose();
  }
});

Deno.test("dispatch cli: the EPIC limit and throttling answer with a WAIT reason; user work is not throttled", async () => {
  const s = await setup();
  try {
    const epic = { id: "t-e", type: "epic", status: "Open" as const };
    s.store.add(epic);
    s.store.add({
      id: "t-e.1",
      chain: [{ ...epic, holder: "none" as const, assignee: "", labels: [] }],
    });
    // three dispatches already recorded for the EPIC
    for (let i = 0; i < 3; i++) {
      await s.log.exec({
        id: null,
        session: `w-${i}`,
        command: `dispatch t-x${i} --to w-${i}`,
        ok: true,
        detail: "epic=t-e",
      });
    }
    // an epic is itself eligible; its own count is 3 too
    const w = await s.next();
    assertEquals([w.action.kind, w.action.detail], ["WAIT", "epic_dispatch_limit"]);
    assert(w.lines.some((l) => l.includes("epic_dispatch_limit")));

    // a hot usage reading withholds non-user work, never user-request work
    s.store.tasks.clear();
    s.store.add({ id: "t-p" });
    await Deno.writeTextFile(
      `${s.stateDir}/usage.json`,
      JSON.stringify({
        week_share: 0.95,
        five_hour_share: 0.1,
        observed_at: "2026-12-02T10:00:00Z",
      }),
    );
    const th = await s.next();
    assertEquals([th.action.kind, th.action.detail], ["WAIT", "usage_throttled"]);
    assert(th.lines.some((l) => l.startsWith("usage: week 0.95")));
    s.store.add({
      id: "t-q",
      chain: [{
        id: "t-req",
        type: "task",
        status: "Open",
        holder: "none",
        assignee: "",
        labels: ["request"],
      }],
    });
    const ok = await s.next();
    assertEquals([ok.action.kind, ok.action.task], ["DISPATCH", "t-q"]);
  } finally {
    await s.dispose();
  }
});

/** EPIC t-e, with one child, at its lifetime dispatch limit (3 recorded dispatches). */
async function epicAtLifetimeLimit(s: Awaited<ReturnType<typeof setup>>) {
  const epic = { id: "t-e", type: "epic", status: "Open" as const };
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

Deno.test("dispatch cli: a WAIT for another reason still names the EPIC at its lifetime limit", async () => {
  const s = await setup();
  try {
    await epicAtLifetimeLimit(s);
    // t-a comes first in the dispatch order and is held by the usage throttle
    s.store.add({ id: "t-a" });
    await Deno.writeTextFile(
      `${s.stateDir}/usage.json`,
      JSON.stringify({
        week_share: 0.95,
        five_hour_share: 0.1,
        observed_at: "2026-12-02T10:00:00Z",
      }),
    );
    const w = await s.next();
    assertEquals([w.action.kind, w.action.detail], ["WAIT", "usage_throttled"]);
    const out = w.lines.join("\n");
    assert(out.includes("EPIC t-e has 3 dispatch/PLAN actions"), out);
    assert(!out.includes("You will be woken when that changes"), out);
    assert(out.includes("Dispatch is held back: usage_throttled. You may be woken when"), out);
    assert(out.includes("no wake-up will come for the EPICs over their lifetime limit"), out);
  } finally {
    await s.dispose();
  }
});

Deno.test("dispatch cli: while only the lifetime EPIC limit holds work, tick never notifies the orchestrator", async () => {
  const s = await setup();
  try {
    await s.registry.upsert({
      id: "orch",
      runtime: "fake",
      handle: "h-orch",
      cwd: "/w",
      env: {},
      model: "m",
      agent_definition: "",
      role: "orchestrator",
      state: "waiting",
    });
    s.runtime.states.set("h-orch", "idle");
    await epicAtLifetimeLimit(s);
    let skew = 0;
    const clock = s.h.ctx.clock;
    s.h.ctx.clock = () => new Date(clock().getTime() + skew);
    const tick = async () => {
      const r = await s.h.cli("tick", "--claude-dir", `${s.stateDir}/claude`);
      assertEquals(r.code, 0, r.errs.join("\n"));
    };
    await tick();
    skew = 11 * 60_000;
    await tick();
    assertEquals(s.runtime.notifies, []);
    assertEquals((await deliveries(s.log, "notify")).length, 0);
    // control: the same tick does wake this orchestrator once a task can be dispatched
    s.store.add({ id: "t-free" });
    await tick();
    assertEquals(s.runtime.notifies, ["h-orch"]);
  } finally {
    await s.dispose();
  }
});

Deno.test("dispatch cli: a worker's close notifies the orchestrator only when it has a DISPATCH to pull", async () => {
  const s = await setup();
  try {
    // an orchestrator session is registered (idle) and a worker holds a started task
    await s.registry.upsert({
      id: "orch",
      runtime: "fake",
      handle: "h-orch",
      cwd: "/w",
      env: {},
      model: "m",
      agent_definition: "",
      role: "orchestrator",
      state: "waiting",
    });
    s.runtime.states.set("h-orch", "idle");
    await s.registry.upsert({
      id: "w-1",
      runtime: "fake",
      handle: "h-w-1",
      cwd: "/w",
      env: {},
      model: "m",
      agent_definition: "",
      role: "worker",
      state: "working",
    });
    s.runtime.states.set("h-w-1", "working");
    s.store.add({ id: "t-1", status: "InProgress", assignee: "w-1", holder: "worker" });

    // 1. nothing queued: the close notifies nobody (it would be an empty wake-up)
    let n = await s.h.cli("next", "--as", "worker", "--session", "w-1");
    assertEquals(n.code, 0);
    let a = lastJson(n.lines);
    assertEquals(a.kind, "WORK");
    assertEquals((await s.h.cli("done", a.id, "--result", "done")).code, 0);
    assertEquals(s.runtime.notifies, []);

    // 2. queue has a task and a free worker: the close notifies the orchestrator, once, no content
    s.runtime.states.set("h-w-1", "idle");
    s.store.add({ id: "t-2", status: "InProgress", assignee: "w-1", holder: "worker" });
    s.store.add({ id: "t-3" });
    n = await s.h.cli("next", "--as", "worker", "--session", "w-1");
    a = lastJson(n.lines);
    assertEquals(a.kind, "WORK");
    assertEquals((await s.h.cli("done", a.id, "--result", "done")).code, 0);
    assertEquals(s.runtime.notifies, ["h-orch"]);
    const d = (await deliveries(s.log, "notify")).at(-1);
    assert(d?.type === "delivery" && d.session === "orch");
    assertEquals(d.text_hash, await textHash(NOTIFY_PROMPT));
    // the orchestrator is busy: a tick does not repeat the same notify (the worker, which now
    // holds nothing, is woken for its own ROLLOVER, which is a different decision)
    await s.h.cli("tick", "--claude-dir", `${s.stateDir}/claude`);
    assertEquals(s.runtime.notifies.filter((h) => h === "h-orch").length, 1);
    // its next decision is the DISPATCH that notify announced
    const o = await s.next();
    assertEquals([o.action.kind, o.action.task, o.action.detail], ["DISPATCH", "t-3", "w-1"]);
  } finally {
    await s.dispose();
  }
});

Deno.test("dispatch cli: without a runtime, tick refuses and dispatch --create is refused", async () => {
  const s = await setup({ runtime: false });
  try {
    s.store.add({ id: "t-1" });
    const t = await s.h.cli("tick", "--claude-dir", `${s.stateDir}/claude`);
    assertEquals(t.code, 1);
    const r = await s.h.cli(
      "dispatch",
      "t-1",
      "--to",
      "w-1",
      "--create",
      "--model",
      "sonnet",
      "--cwd",
      "/w",
    );
    assertEquals(r.code, 1);
    assertEquals(s.store.tasks.get("t-1")!.status, "Open");
  } finally {
    await s.dispose();
  }
});

Deno.test("dispatch cli: a DISPATCH call that fails still leaves its started line (bt-rcq.55 L1)", async () => {
  const s = await setup({ runtime: false });
  try {
    s.store.add({ id: "t-1" });
    const n = await s.next();
    assertEquals(n.action.kind, "DISPATCH");
    const r = await s.h.exec(n.action.commands[0]);
    assertEquals(r.code, 1);
    const rec = (await s.log.actions()).get(n.action.id);
    assert(rec?.started_at, "the failed call began, so a started line exists");
    assertEquals(rec.done_at, undefined);
  } finally {
    await s.dispose();
  }
});

Deno.test("dispatch cli: the policy workspace reaches the created session; none leaves it unset", async () => {
  for (const workspace of ["baton", undefined]) {
    const s = await setup();
    try {
      if (workspace) {
        await Deno.writeTextFile(
          `${s.stateDir}/dispatch-policy.json`,
          `{"workspace":"${workspace}"}`,
        );
      }
      s.store.add({ id: "t-1" });
      const n = await s.next();
      const r = await s.h.exec(n.action.commands[0]);
      assertEquals(r.code, 0, r.errs.join("\n"));
      assertEquals(s.runtime.created.map((c) => c.workspace), [workspace]);
    } finally {
      await s.dispose();
    }
  }
});

Deno.test("dispatch cli: a new worker's tab gets BEADS_ACTOR with its session name", async () => {
  const s = await setup();
  try {
    s.store.add({ id: "t-1" });
    const n = await s.next();
    const r = await s.h.exec(n.action.commands[0]);
    assertEquals(r.code, 0, r.errs.join("\n"));
    assertEquals(s.runtime.created.map((c) => c.env.BEADS_ACTOR), ["w-1"]);
  } finally {
    await s.dispose();
  }
});

Deno.test("dispatch cli: WORK tells a worker that was created without BEADS_ACTOR to write as itself", async () => {
  const s = await setup();
  try {
    await s.registry.upsert({
      id: "w-1",
      runtime: "fake",
      handle: "h-w-1",
      cwd: "/w",
      env: {},
      model: "sonnet",
      agent_definition: "",
      role: "worker",
      state: "waiting",
    });
    s.runtime.states.set("h-w-1", "idle");
    s.store.add({ id: "t-1", status: "InProgress", assignee: "w-1", holder: "worker" });
    // the first issue and the re-print of the open WORK both carry it
    for (let i = 0; i < 2; i++) {
      const w = await s.h.cli("next", "--as", "worker", "--session", "w-1");
      assertEquals(w.code, 0, w.errs.join("\n"));
      assertEquals(lastJson(w.lines).kind, "WORK");
      assert(
        w.lines.join("\n").includes(
          "  BEADS_DIR='/beads-fake' bd comments add 't-1' -f COMMENT_FILE --actor 'w-1'",
        ),
        w.lines.join("\n"),
      );
    }
  } finally {
    await s.dispose();
  }
});

Deno.test("dispatch cli: a first `next --as orchestrator` registers the session in L6 (no handle), a later one keeps it", async () => {
  const s = await setup();
  try {
    assertEquals(await s.registry.get("orch"), null);
    await s.next();
    const rec = await s.registry.get("orch");
    assertEquals([rec?.role, rec?.state, rec?.handle, rec?.runtime], [
      "orchestrator",
      "working",
      "",
      "self",
    ]);
    // a handle written afterwards is never overwritten by a later `next`
    await s.registry.upsert({ ...rec!, handle: "h-orch" });
    await s.next();
    assertEquals((await s.registry.get("orch"))?.handle, "h-orch");
    // the registered orchestrator is not a worker: it does not take a worker slot
    assertEquals((await s.registry.list()).filter((r) => r.role === "worker").length, 0);
  } finally {
    await s.dispose();
  }
});

Deno.test("dispatch cli: a self-registered orchestrator's L4 state is read from its own Herdr pane (bt-rcq.55 L4)", async () => {
  const s = await setup();
  try {
    const orchStates = async () => {
      const out: string[] = [];
      for (const e of await s.log.events()) {
        if (e.type === "runtime" && e.session === "orch") out.push(e.state);
      }
      return out;
    };
    await s.next();
    assertEquals((await orchStates()).at(-1), "not_read");
    const env0 = s.h.ctx.env;
    s.h.ctx.env = (n) => n === "HERDR_PANE_ID" ? "p-orch" : env0(n);
    s.runtime.states.set("p-orch", "working");
    await s.next();
    assertEquals((await orchStates()).at(-1), "working");
    // read only: the pane is not stored as a handle, so a notify to it stays skipped
    assertEquals((await s.registry.get("orch"))?.handle, "");
  } finally {
    await s.dispose();
  }
});

Deno.test("dispatch cli: `next --as orchestrator` on a name registered as a worker warns and still answers", async () => {
  const s = await setup();
  try {
    await s.registry.upsert({
      id: "orch",
      runtime: "fake",
      handle: "h",
      cwd: "/w",
      env: {},
      model: "sonnet",
      agent_definition: "worker",
      role: "worker",
      state: "working",
    });
    const r = await s.h.cli("next", "--as", "orchestrator", "--session", "orch");
    assertEquals(r.code, 0, r.errs.join("\n"));
    assert(r.errs.some((l) => l.includes("not registered")), r.errs.join("\n"));
    assertEquals((await s.registry.get("orch"))?.role, "worker");
  } finally {
    await s.dispose();
  }
});

Deno.test("dispatch cli: an unreadable sessions.json still lets `next --as orchestrator` answer; a worker `next` registers nothing", async () => {
  const s = await setup();
  try {
    await Deno.writeTextFile(`${s.stateDir}/sessions.json`, "not json");
    const r = await s.h.cli("next", "--as", "orchestrator", "--session", "orch");
    assertEquals(r.code, 0, r.errs.join("\n"));
    assert(r.errs.some((l) => l.includes("not registered")), r.errs.join("\n"));
    await Deno.remove(`${s.stateDir}/sessions.json`);
    const w = await s.h.cli("next", "--as", "worker", "--session", "w-9");
    assertEquals(w.code, 0, w.errs.join("\n"));
    assertEquals(await s.registry.list(), []);
  } finally {
    await s.dispose();
  }
});
