// L4 (spec §3.1): `next` writes the adapter state of its own session, as `tick` does for every
// registered one (bt-rcq.51).
import { assertEquals } from "./deps.ts";
import { ActionLog, type LogEvent } from "../src/log/actions.ts";
import { SessionRegistry } from "../src/log/sessions.ts";
import { tempDir } from "./scratch_db.ts";
import { FakeRuntime, FakeStore, harness } from "./dispatch_support.ts";

async function runtimeRecords(stateDir: string, session: string): Promise<LogEvent[]> {
  const log = new ActionLog(`${stateDir}/actions.jsonl`, () => new Date());
  return (await log.events()).filter((e) => e.type === "runtime" && e.session === session);
}

Deno.test("L4: an orchestrator next (no adapter handle) writes not_read with the reason", async () => {
  const stateDir = await tempDir();
  try {
    const registry = new SessionRegistry(`${stateDir}/sessions.json`);
    const runtime = new FakeRuntime(registry);
    const store = new FakeStore();
    const h = harness({
      stateDir,
      beadsDir: "/beads-fake",
      makeStore: (o) => store.forSession(o.session),
      runtime,
    });
    const r = await h.cli("next", "--as", "orchestrator", "--session", "orch");
    assertEquals(r.code, 0, r.errs.join("\n"));
    const recs = await runtimeRecords(stateDir, "orch");
    assertEquals(recs.length, 1);
    assertEquals((recs[0] as { state: string }).state, "not_read");
    assertEquals((recs[0] as { reason?: string }).reason, "no adapter handle");
    // one record per call, also when the open action is printed again
    await h.cli("next", "--as", "orchestrator", "--session", "orch");
    assertEquals((await runtimeRecords(stateDir, "orch")).length, 2);
  } finally {
    await Deno.remove(stateDir, { recursive: true });
  }
});

Deno.test("L4: a worker next with a handle writes the state the adapter reads", async () => {
  const stateDir = await tempDir();
  try {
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
      id: "w-1",
      runtime: "fake",
      handle: "h-w-1",
      cwd: "/w",
      env: {},
      model: "sonnet",
      agent_definition: "",
      role: "worker",
      state: "starting",
    });
    runtime.states.set("h-w-1", "working");
    const r = await h.cli("next", "--as", "worker", "--session", "w-1");
    assertEquals(r.code, 0, r.errs.join("\n"));
    const recs = await runtimeRecords(stateDir, "w-1");
    assertEquals(recs.length, 1);
    assertEquals((recs[0] as { state: string }).state, "working");
    assertEquals((recs[0] as { reason?: string }).reason, undefined);
  } finally {
    await Deno.remove(stateDir, { recursive: true });
  }
});

Deno.test("L4: a state read that throws is recorded unknown with a reason and does not fail next", async () => {
  const stateDir = await tempDir();
  try {
    const registry = new SessionRegistry(`${stateDir}/sessions.json`);
    const runtime = new FakeRuntime(registry);
    runtime.state = () => Promise.reject(new Error("pane unreachable"));
    const store = new FakeStore();
    const h = harness({
      stateDir,
      beadsDir: "/beads-fake",
      makeStore: (o) => store.forSession(o.session),
      runtime,
    });
    await registry.upsert({
      id: "w-1",
      runtime: "fake",
      handle: "h-w-1",
      cwd: "/w",
      env: {},
      model: "sonnet",
      agent_definition: "",
      role: "worker",
      state: "starting",
    });
    const r = await h.cli("next", "--as", "worker", "--session", "w-1");
    assertEquals(r.code, 0, r.errs.join("\n"));
    const recs = await runtimeRecords(stateDir, "w-1");
    assertEquals(recs.length, 1);
    assertEquals((recs[0] as { state: string }).state, "unknown");
    assertEquals(
      (recs[0] as { reason?: string }).reason,
      "the adapter state read failed: pane unreachable",
    );
  } finally {
    await Deno.remove(stateDir, { recursive: true });
  }
});

Deno.test("L4: a session with no registry record is recorded not_read, not skipped", async () => {
  const stateDir = await tempDir();
  try {
    const registry = new SessionRegistry(`${stateDir}/sessions.json`);
    const runtime = new FakeRuntime(registry);
    const store = new FakeStore();
    const h = harness({
      stateDir,
      beadsDir: "/beads-fake",
      makeStore: (o) => store.forSession(o.session),
      runtime,
    });
    await h.cli("next", "--as", "worker", "--session", "w-9");
    const recs = await runtimeRecords(stateDir, "w-9");
    assertEquals(recs.length, 1);
    assertEquals((recs[0] as { state: string }).state, "not_read");
    assertEquals((recs[0] as { reason?: string }).reason, "session not registered");
  } finally {
    await Deno.remove(stateDir, { recursive: true });
  }
});
