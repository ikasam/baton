// Regression test for the Codex finding of review 7 (round 9): a lifecycle stop that became
// active after a DISPATCH was printed forbids creating the worker and handing the task off.
import { assert, assertEquals } from "./deps.ts";
import { SessionRegistry } from "../src/log/sessions.ts";
import { tempDir } from "./scratch_db.ts";
import { FakeRuntime, FakeStore, harness, lastJson } from "./dispatch_support.ts";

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
