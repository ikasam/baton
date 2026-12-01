// Regression tests for the two Codex findings of review 7: (1) `dispatch --create` recovers a
// worker that is positively gone; (2) `next --as orchestrator` issues RECEIVE and the lifecycle
// stop without the dispatch queue, and a failing queue read degrades to WAIT.
import { assert, assertEquals } from "./deps.ts";
import { AuditStore } from "../src/audit/audit.ts";
import { ActionLog } from "../src/log/actions.ts";
import { SessionRegistry } from "../src/log/sessions.ts";
import type { SessionRecord } from "../src/log/sessions.ts";
import type { TaskStore } from "../src/store/port.ts";
import { tempDir } from "./scratch_db.ts";
import { FakeRuntime, FakeStore, harness, lastJson } from "./dispatch_support.ts";

const CREATE = ["--create", "--model", "sonnet", "--cwd", "/w"];

async function setup(wrap?: (s: TaskStore) => TaskStore) {
  const stateDir = await tempDir();
  const registry = new SessionRegistry(`${stateDir}/sessions.json`);
  const runtime = new FakeRuntime(registry);
  const store = new FakeStore();
  const h = harness({
    stateDir,
    beadsDir: "/beads-fake",
    makeStore: (o) => wrap ? wrap(store.forSession(o.session)) : store.forSession(o.session),
    runtime,
  });
  const log = new ActionLog(`${stateDir}/actions.jsonl`, h.ctx.clock);
  return {
    stateDir,
    registry,
    runtime,
    store,
    h,
    log,
    dispose: () => Deno.remove(stateDir, { recursive: true }),
  };
}

const planned = (state: SessionRecord["state"] = "planned"): SessionRecord => ({
  id: "w-1",
  runtime: "fake",
  handle: "h-w-1",
  cwd: "/w",
  env: {},
  model: "m",
  agent_definition: "",
  role: "worker",
  state,
});

// ---- (1) a gone worker is recovered by --create ------------------------------------------

Deno.test("fix40 (1): a worker that exited during bootstrap delivery is recovered by the printed --create line", async () => {
  const s = await setup();
  try {
    s.store.add({ id: "t-1" });
    s.runtime.promptResult = "gone";
    const first = await s.h.cli("dispatch", "t-1", "--to", "w-1", ...CREATE);
    assertEquals(first.code, 1);
    assertEquals((await s.registry.get("w-1"))?.state, "planned");
    // the worker is now gone (exited); the retry must not be stuck on "exited, not idle"
    s.runtime.states.set("h-w-1", "exited");
    s.runtime.promptResult = "delivered";
    const retry = await s.h.cli("dispatch", "t-1", "--to", "w-1", ...CREATE);
    assertEquals(retry.code, 0, retry.errs.join("\n"));
    assertEquals(s.runtime.created.length, 2, "the adapter's create replaced the gone session");
    assertEquals(s.store.tasks.get("t-1")!.assignee, "w-1");
    assertEquals((await s.registry.get("w-1"))?.state, "working");
  } finally {
    await s.dispose();
  }
});

Deno.test("fix40 (1): an absent runtime state is recovered too, but active tasks still refuse", async () => {
  const s = await setup();
  try {
    await s.registry.upsert(planned("working"));
    s.store.add({ id: "t-1" });
    s.store.add({ id: "t-2", status: "Hooked", assignee: "w-1", holder: "worker" });
    // no runtime state for h-w-1: absent
    const refused = await s.h.cli("dispatch", "t-1", "--to", "w-1", ...CREATE);
    assertEquals(refused.code, 1);
    assert(refused.errs.join("\n").includes("active task"), refused.errs.join("\n"));
    assertEquals(s.runtime.created.length, 0);
    s.store.tasks.get("t-2")!.status = "Closed";
    const ok = await s.h.cli("dispatch", "t-1", "--to", "w-1", ...CREATE);
    assertEquals(ok.code, 0, ok.errs.join("\n"));
    assertEquals(s.runtime.created.length, 1);
  } finally {
    await s.dispose();
  }
});

Deno.test("fix40 (1): a live non-idle worker and an unknown state are never replaced", async () => {
  const s = await setup();
  try {
    await s.registry.upsert(planned());
    s.store.add({ id: "t-1" });
    for (const st of ["working", "starting", "dialog", "unknown"] as const) {
      s.runtime.states.set("h-w-1", st);
      const r = await s.h.cli("dispatch", "t-1", "--to", "w-1", ...CREATE);
      assertEquals(r.code, 1, st);
      assert(r.errs.join("\n").includes(`is ${st}, not idle`), r.errs.join("\n"));
    }
    assertEquals(s.runtime.created.length, 0);
    assertEquals(s.store.tasks.get("t-1")!.assignee, "");
    // without --create a gone worker is still refused
    s.runtime.states.set("h-w-1", "exited");
    const plain = await s.h.cli("dispatch", "t-1", "--to", "w-1");
    assertEquals(plain.code, 1);
    assertEquals(s.runtime.created.length, 0);
  } finally {
    await s.dispose();
  }
});

// ---- (2) next --as orchestrator without the dispatch queue --------------------------------

const outage = (st: TaskStore): TaskStore => ({
  ...st,
  listUnassignedOpen: () => Promise.reject(new Error("bd down")),
});

const turn = (key: string) => ({
  type: "human_turn" as const,
  key,
  session: "orch",
  at: "2026-12-01T00:00:00.000Z",
  text_hash: "h",
  source: "user" as const,
  request: null,
});

Deno.test("fix40 (2): RECEIVE is issued while the task store is down", async () => {
  const s = await setup(outage);
  try {
    await new AuditStore(s.stateDir).append([turn("t1")]);
    const r = await s.h.cli("next", "--as", "orchestrator", "--session", "orch");
    assertEquals(r.code, 0, r.errs.join("\n"));
    assertEquals(lastJson(r.lines).kind, "RECEIVE");
    assert(!r.errs.join("\n").includes("bd down"), "the queue was never read");
  } finally {
    await s.dispose();
  }
});

Deno.test("fix40 (2): the lifecycle stop is issued while the task store is down", async () => {
  const s = await setup(outage);
  try {
    await Deno.writeTextFile(`${s.stateDir}/lifecycle.json`, '{"kinds":["away"]}');
    const r = await s.h.cli("next", "--as", "orchestrator", "--session", "orch");
    assertEquals(r.code, 0, r.errs.join("\n"));
    assertEquals(lastJson(r.lines).kind, "STOP");
  } finally {
    await s.dispose();
  }
});

Deno.test("fix40 (2): a failing queue read yields WAIT dispatch_unavailable with a warning and an L1 record", async () => {
  const s = await setup(outage);
  try {
    const r = await s.h.cli("next", "--as", "orchestrator", "--session", "orch");
    assertEquals(r.code, 0, r.errs.join("\n"));
    const p = lastJson(r.lines);
    assertEquals(p.kind, "WAIT");
    assertEquals(p.detail, "dispatch_unavailable");
    assert(r.errs.join("\n").includes("bd down"), r.errs.join("\n"));
    assert(r.errs.join("\n").includes("dispatch_unavailable"), r.errs.join("\n"));
    const ev = (await s.log.events()).filter((e) =>
      e.type === "exec" && !e.ok && e.command === "dispatch_view"
    );
    assertEquals(ev.length, 1);
  } finally {
    await s.dispose();
  }
});
