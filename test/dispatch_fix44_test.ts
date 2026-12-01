// Regression test for the Codex finding of review 7 (round 9): a lifecycle stop that became
// active after a DISPATCH was printed forbids creating the worker and handing the task off.
import { assert, assertEquals } from "./deps.ts";
import { SessionRegistry } from "../src/log/sessions.ts";
import { tempDir } from "./scratch_db.ts";
import { FakeRuntime, FakeStore, harness, lastJson } from "./dispatch_support.ts";

Deno.test("fix44: two dispatches of different tasks to one idle worker are serialized", async () => {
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
    runtime.states.set("h-w-1", "idle");
    store.add({ id: "t-1" });
    store.add({ id: "t-2" });
    const [a, b] = await Promise.all([
      h.cli("dispatch", "t-1", "--to", "w-1"),
      h.cli("dispatch", "t-2", "--to", "w-1"),
    ]);
    assertEquals([a.code, b.code].sort(), [0, 1], `${a.errs.join()} | ${b.errs.join()}`);
    const owned = ["t-1", "t-2"].filter((t) => store.tasks.get(t)!.assignee === "w-1");
    assertEquals(owned.length, 1, "exactly one task is assigned to the worker");
  } finally {
    await Deno.remove(stateDir, { recursive: true });
  }
});

Deno.test("fix44: a create that throws while delivering the bootstrap leaves the worker planned", async () => {
  const stateDir = await tempDir();
  try {
    const registry = new SessionRegistry(`${stateDir}/sessions.json`);
    const runtime = new FakeRuntime(registry);
    // like the real adapter: the record is persisted, then the prompt transport throws
    const create = runtime.create.bind(runtime);
    runtime.create = async (spec) => {
      await create(spec);
      throw new Error("herdr agent prompt transport error");
    };
    const store = new FakeStore();
    const h = harness({
      stateDir,
      beadsDir: "/beads-fake",
      makeStore: (o) => store.forSession(o.session),
      runtime,
    });
    store.add({ id: "t-1" });
    const n = await h.cli("next", "--as", "orchestrator", "--session", "orch");
    const line = lastJson(n.lines).commands[0];
    assertEquals(lastJson(n.lines).kind, "DISPATCH");
    const r = await h.exec(line);
    assertEquals(r.code, 1);
    assertEquals((await registry.get("w-1"))?.state, "planned");
    assertEquals(store.tasks.get("t-1")!.assignee, "", "the task stays unassigned");
    // a plain (no --create) dispatch to the unbootstrapped worker is refused
    runtime.states.set("h-w-1", "idle");
    const plain = await h.cli("dispatch", "t-1", "--to", "w-1");
    assertEquals(plain.code, 1);
    assertEquals(store.tasks.get("t-1")!.assignee, "");
  } finally {
    await Deno.remove(stateDir, { recursive: true });
  }
});

Deno.test("fix44: a stop active after the DISPATCH was printed blocks create and handoff", async () => {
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
    store.add({ id: "t-1" });
    const n = await h.cli("next", "--as", "orchestrator", "--session", "orch");
    const p = lastJson(n.lines);
    assertEquals(p.kind, "DISPATCH");

    await Deno.writeTextFile(`${stateDir}/lifecycle.json`, '{"kinds":["away"]}');
    const r = await h.exec(p.commands[0]);
    assertEquals(r.code, 1);
    assert(r.errs.join("\n").includes("lifecycle stop"), r.errs.join("\n"));
    assertEquals(runtime.created.length, 0, "no session was created");
    assertEquals(store.tasks.get("t-1")!.assignee, "", "the task did not change hands");
  } finally {
    await Deno.remove(stateDir, { recursive: true });
  }
});
