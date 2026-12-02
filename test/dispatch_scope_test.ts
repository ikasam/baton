// The pilot scope (policy `scopeLabel`, spec §6 step 3): only tasks carrying the label are
// dispatched. A task without it is out of range for the dispatch decision, `baton dispatch`, tick and
// notify alike. No `scopeLabel` is today's behaviour; an invalid one fails closed.
import { assert, assertEquals } from "./deps.ts";
import { decideDispatch, ineligibleReason } from "../src/dispatch/decide.ts";
import { dispatchInput, readPolicy } from "../src/dispatch/view.ts";
import {
  DEFAULT_DISPATCH_POLICY,
  type DispatchTask,
  type DispatchView,
  INVALID_SCOPE_LABEL,
} from "../src/dispatch/types.ts";
import { SessionRegistry } from "../src/log/sessions.ts";
import { tempDir } from "./scratch_db.ts";
import { FakeRuntime, FakeStore, harness, lastJson } from "./dispatch_support.ts";

const task = (id: string, labels: string[] = []): DispatchTask => ({
  id,
  title: id,
  type: "task",
  status: "Open",
  holder: "none",
  assignee: "",
  labels,
  openBlockers: [],
  chain: [],
});
const view = (queue: DispatchTask[], scopeLabel?: string): DispatchView => ({
  queue,
  workers: [],
  usage: { known: false, reason: "none" },
  policy: { ...DEFAULT_DISPATCH_POLICY, cwd: "/work", scopeLabel },
  epicDispatches: {},
});
const targetOf = (v: DispatchView) => {
  const a = decideDispatch(v);
  return a?.kind === "DISPATCH" ? a.target : a;
};

Deno.test("scope: an unlabeled task is never chosen; without a scopeLabel nothing changes", () => {
  const q = [task("t-1"), task("t-2", ["baton"]), task("t-3", ["other"])];
  // no scope = today's behaviour: the oldest eligible task by id, labeled or not
  assertEquals(targetOf(view(q)), "t-1");
  assertEquals(targetOf(view([task("t-1", ["baton"])])), "t-1");
  // a scope: the oldest task WITH the label, the others are not chosen
  assertEquals(targetOf(view(q, "baton")), "t-2");
  assertEquals(decideDispatch(view([task("t-1"), task("t-3", ["other"])], "baton")), null);
  // the reason names the scope; a task in range is judged by the usual rules
  assertEquals(ineligibleReason(task("t-1"), "baton"), "out of scope (no label baton)");
  assertEquals(ineligibleReason(task("t-2", ["baton"]), "baton"), undefined);
  assertEquals(ineligibleReason(task("t-1")), undefined);
  assertEquals(
    ineligibleReason({ ...task("t-g", ["baton"]), type: "gate" }, "baton"),
    "gate",
  );
  // an invalid scope keeps everything out of range (fail closed)
  assertEquals(decideDispatch(view([task("t-2", ["baton"])], INVALID_SCOPE_LABEL)), null);
  assert(
    ineligibleReason(task("t-2", ["baton"]), INVALID_SCOPE_LABEL)!.includes("not a plain label"),
  );
});

Deno.test("scope: the R14 snapshot lists only the tasks in range", () => {
  const q = [task("t-1"), task("t-2", ["baton"])];
  const a = dispatchInput(view(q, "baton")) as { eligible: string[] };
  assertEquals(a.eligible, ["t-2"]);
  const b = dispatchInput(view(q)) as { eligible: string[] };
  assertEquals(b.eligible, ["t-1", "t-2"]);
});

Deno.test("scope: dispatch-policy.json scopeLabel is read; a bad value fails closed; none is no scope", async () => {
  const dir = await tempDir();
  try {
    const read = async (json: string | undefined) => {
      if (json !== undefined) await Deno.writeTextFile(`${dir}/dispatch-policy.json`, json);
      return (await readPolicy(dir)).scopeLabel;
    };
    assertEquals(await read(undefined), undefined); // no file
    assertEquals(await read("{}"), undefined);
    assertEquals(await read('{"scopeLabel":"baton"}'), "baton");
    // a file that is there but corrupt or not an object may have held a scope: fail closed too
    for (const corrupt of ['{"scopeLabel":"baton","maxWorkers":1', "[]", "null", "not json"]) {
      assertEquals(await read(corrupt), INVALID_SCOPE_LABEL, corrupt);
    }
    for (const bad of ['""', "null", "5", '"a b"', '"-x"', '"$(x)"', `"${"a".repeat(65)}"`]) {
      assertEquals(await read(`{"scopeLabel":${bad}}`), INVALID_SCOPE_LABEL, bad);
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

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
  await Deno.writeTextFile(`${stateDir}/dispatch-policy.json`, '{"scopeLabel":"baton"}');
  return {
    stateDir,
    registry,
    runtime,
    store,
    h,
    dispose: () => Deno.remove(stateDir, { recursive: true }),
  };
}
const NEXT = ["next", "--as", "orchestrator", "--session", "orch"];

Deno.test("scope: next and baton dispatch leave an unlabeled task alone", async () => {
  const s = await setup();
  try {
    s.store.add({ id: "t-1" });
    // only an out-of-range task: no DISPATCH, nothing to do
    const first = lastJson((await s.h.cli(...NEXT)).lines);
    assertEquals(first.kind, "WAIT");
    // the printed-line command is refused for it too, and writes nothing
    const run = await s.h.cli(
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
    assertEquals(run.code, 1);
    assert(run.errs.join("\n").includes("out of scope"), run.errs.join("\n"));
    assertEquals(s.store.tasks.get("t-1")!.assignee, "");
    // an in-range task is dispatched, though it has a higher id
    s.store.add({ id: "t-2", labels: ["baton"] });
    const n = lastJson((await s.h.cli(...NEXT)).lines);
    assertEquals([n.kind, n.task], ["DISPATCH", "t-2"]);
    const ok = await s.h.exec(n.commands[0]);
    assertEquals(ok.code, 0, ok.errs.join("\n"));
    assertEquals(s.store.tasks.get("t-2")!.assignee, "w-1");
    assertEquals(s.store.tasks.get("t-1")!.assignee, "");
  } finally {
    await s.dispose();
  }
});

Deno.test("scope: notify and tick do not wake the orchestrator for an out-of-range task", async () => {
  const s = await setup();
  try {
    for (
      const [id, role, handle, state] of [
        ["orch", "orchestrator", "h-orch", "waiting"],
        ["w-1", "worker", "h-w-1", "working"],
      ] as const
    ) {
      await s.registry.upsert({
        id,
        runtime: "fake",
        handle,
        cwd: "/w",
        env: {},
        model: "m",
        agent_definition: "",
        role,
        state,
      });
    }
    s.runtime.states.set("h-orch", "idle");
    s.runtime.states.set("h-w-1", "idle");
    // the worker's last task closes while only an out-of-range task is queued: no wake-up
    s.store.add({ id: "t-1", status: "InProgress", assignee: "w-1", holder: "worker" });
    s.store.add({ id: "t-3" });
    const n = lastJson((await s.h.cli("next", "--as", "worker", "--session", "w-1")).lines);
    assertEquals((await s.h.cli("done", n.id, "--result", "done")).code, 0);
    await s.h.cli("tick", "--claude-dir", `${s.stateDir}/claude`);
    assertEquals(s.runtime.notifies.filter((h) => h === "h-orch"), []);
    // an in-range task in the queue: the orchestrator is woken (the same decision `next` gives)
    s.store.add({ id: "t-4", labels: ["baton"] });
    await s.h.cli("tick", "--claude-dir", `${s.stateDir}/claude`);
    assertEquals(s.runtime.notifies.filter((h) => h === "h-orch").length, 1);
    const o = lastJson((await s.h.cli(...NEXT)).lines);
    assertEquals([o.kind, o.task], ["DISPATCH", "t-4"]);
  } finally {
    await s.dispose();
  }
});
