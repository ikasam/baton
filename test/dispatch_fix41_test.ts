// Regression tests for the two Codex findings of review 8: an open DISPATCH no longer shadows
// RECEIVE / the lifecycle stop, and the throttle verdict is revalidated before it is kept or run.
import { assert, assertEquals } from "./deps.ts";
import { AuditStore } from "../src/audit/audit.ts";
import { ActionLog } from "../src/log/actions.ts";
import { SessionRegistry } from "../src/log/sessions.ts";
import { tempDir } from "./scratch_db.ts";
import { FakeRuntime, FakeStore, harness, lastJson } from "./dispatch_support.ts";

const CREATE = ["--create", "--model", "sonnet", "--cwd", "/w"];
const NEXT = ["next", "--as", "orchestrator", "--session", "orch"];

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
  return { stateDir, store, h, log, dispose: () => Deno.remove(stateDir, { recursive: true }) };
}

const usage = (stateDir: string, week: number, five: number) =>
  Deno.writeTextFile(
    `${stateDir}/usage.json`,
    JSON.stringify({
      week_share: week,
      five_hour_share: five,
      observed_at: "2026-12-02T10:00:00.000Z",
    }),
  );

const turn = (key: string) => ({
  type: "human_turn" as const,
  key,
  session: "orch",
  at: "2026-12-01T00:00:00.000Z",
  text_hash: "h",
  source: "user" as const,
  request: null,
});

Deno.test("fix41 (1): a still-valid open DISPATCH is re-printed, not duplicated", async () => {
  const s = await setup();
  try {
    s.store.add({ id: "t-1" });
    const first = lastJson((await s.h.cli(...NEXT)).lines);
    assertEquals(first.kind, "DISPATCH");
    const again = lastJson((await s.h.cli(...NEXT)).lines);
    assertEquals(again.id, first.id);
    const issued = [...(await s.log.actions()).values()].filter((a) => a.kind === "DISPATCH");
    assertEquals(issued.length, 1);
  } finally {
    await s.dispose();
  }
});

Deno.test("fix41 (1): RECEIVE is issued while an eligible DISPATCH is open", async () => {
  const s = await setup();
  try {
    s.store.add({ id: "t-1" });
    const first = lastJson((await s.h.cli(...NEXT)).lines);
    assertEquals(first.kind, "DISPATCH");
    await new AuditStore(s.stateDir).append([turn("t1")]);
    const r = lastJson((await s.h.cli(...NEXT)).lines);
    assertEquals(r.kind, "RECEIVE");
    assertEquals((await s.log.actions()).get(first.id)?.done_at !== undefined, true);
  } finally {
    await s.dispose();
  }
});

Deno.test("fix41 (1): the lifecycle stop is issued while an eligible DISPATCH is open", async () => {
  const s = await setup();
  try {
    s.store.add({ id: "t-1" });
    assertEquals(lastJson((await s.h.cli(...NEXT)).lines).kind, "DISPATCH");
    await Deno.writeTextFile(`${s.stateDir}/lifecycle.json`, '{"kinds":["away"]}');
    assertEquals(lastJson((await s.h.cli(...NEXT)).lines).kind, "STOP");
  } finally {
    await s.dispose();
  }
});

Deno.test("fix41 (2): usage crossing the threshold while a DISPATCH is open gives WAIT usage_throttled and the command refuses", async () => {
  const s = await setup();
  try {
    s.store.add({ id: "t-1" });
    await usage(s.stateDir, 0.1, 0.1);
    const first = lastJson((await s.h.cli(...NEXT)).lines);
    assertEquals(first.kind, "DISPATCH");
    await usage(s.stateDir, 0.95, 0.1);
    const w = lastJson((await s.h.cli(...NEXT)).lines);
    assertEquals(w.kind, "WAIT");
    assertEquals(w.detail, "usage_throttled");
    // the printed line is refused at execution time, nothing written
    const run = await s.h.exec(first.commands[0]);
    assertEquals(run.code, 1);
    assert(run.errs.join("\n").includes("throttled"), run.errs.join("\n"));
    assertEquals(s.store.tasks.get("t-1")!.assignee, "");
  } finally {
    await s.dispose();
  }
});

Deno.test("fix41 (2): the five-hour policy limit is read at execution time", async () => {
  const s = await setup();
  try {
    s.store.add({ id: "t-1" });
    await usage(s.stateDir, 0.1, 0.6);
    const r = await s.h.cli("dispatch", "t-1", "--to", "w-1", ...CREATE);
    assertEquals(r.code, 0, r.errs.join("\n"));
    s.store.add({ id: "t-2" });
    await Deno.writeTextFile(`${s.stateDir}/dispatch-policy.json`, '{"fiveHourLimit":0.5}');
    const t = await s.h.cli("dispatch", "t-2", "--to", "w-2", ...CREATE);
    assertEquals(t.code, 1);
    assertEquals(s.store.tasks.get("t-2")!.assignee, "");
  } finally {
    await s.dispose();
  }
});

Deno.test("fix41 (2): a user-request task is still dispatched under throttle", async () => {
  const s = await setup();
  try {
    s.store.add({ id: "t-1" });
    s.store.add({
      id: "t-2",
      chain: [{
        id: "r-1",
        type: "task",
        status: "Open",
        holder: "none",
        assignee: "",
        labels: ["request"],
      }],
    });
    await usage(s.stateDir, 0.95, 0.95);
    const n = lastJson((await s.h.cli(...NEXT)).lines);
    assertEquals(n.kind, "DISPATCH");
    assertEquals(n.task, "t-2");
    const r = await s.h.exec(n.commands[0]);
    assertEquals(r.code, 0, r.errs.join("\n"));
  } finally {
    await s.dispose();
  }
});
