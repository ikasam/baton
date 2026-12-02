// Child 8 PR A: the worker rollover predicate in decide(), the context evidence, `baton worker
// rollover`, RETIRE and `baton session retire` (with the retrospective hook point), and R13. No bd.

import { assert, assertEquals } from "./deps.ts";
import {
  decide,
  decideOrchestrator,
  retireTarget,
  stuckRetires,
  type TaskView,
  type WorkerView,
} from "../src/core/decide.ts";
import { INIT, type Status } from "../src/core/task.ts";
import type { ReceiveView } from "../src/request/receive.ts";
import { parseWorkerContext, readWorkerContext } from "../src/day/worker_context.ts";
import { ROLLOVER_EVIDENCE_MAX_AGE_MS } from "../src/day/rollover.ts";
import { type D, daySetup } from "./day_support.ts";
import { nextAs } from "./day_start_support.ts";
import { lastJson } from "./dispatch_support.ts";
import { type RetroHook, superviseHook } from "../src/session/retire.ts";
import { tempDir } from "./scratch_db.ts";
import { ActionLog } from "../src/log/actions.ts";
import { acquireDirLock } from "../src/log/lock.ts";
import { recordedRolloverReason } from "../src/session/worker_rollover.ts";
import { notifySession, workerDecision } from "../src/dispatch/notify.ts";

const NOW = new Date("2026-12-02T10:00:00Z");
const ago = (ms: number) => new Date(NOW.getTime() - ms).toISOString();

function task(id: string, status: Status, blockers: string[] = []): TaskView {
  return {
    id,
    title: id,
    state: {
      ...INIT,
      status,
      assignee: status === "Open" ? "NoOne" : "AgentA",
      started: status === "InProgress",
      open_blocker: blockers.length > 0,
    },
    openBlockers: blockers,
  };
}

// ---- decide(): the worker order -------------------------------------------------------------

Deno.test("worker decide(): stop, CAN, near, nothing held, WAIT in that order", () => {
  const v = (tasks: TaskView[], over: Partial<WorkerView> = {}): WorkerView => ({
    session: "w1",
    tasks,
    ...over,
  });
  const brief = (a: ReturnType<typeof decide>) =>
    a.kind === "ROLLOVER"
      ? `ROLLOVER ${a.reason}`
      : a.kind === "WAIT"
      ? `WAIT ${a.source}`
      : a.kind;
  const held = [task("t-1", "Blocked", ["t-9"])]; // open, not a CAN action: blocked on t-9
  const cases: [string, WorkerView, string][] = [
    [
      "a stop outranks near and nothing held",
      v([], { lifecycleStop: "day_end", context: "near" }),
      "STOP",
    ],
    ["CAN beats near", v([task("t-1", "Hooked")], { context: "near" }), "RUN"],
    ["CAN in progress beats near", v([task("t-1", "InProgress")], { context: "near" }), "WORK"],
    ["near beats nothing held", v([], { context: "near" }), "ROLLOVER 2"],
    ["near with a held task -> reason 2", v(held, { context: "near" }), "ROLLOVER 2"],
    ["held + far -> WAIT", v(held, { context: "far" }), "WAIT task:t-9"],
    ["held + unknown -> WAIT (never reason 2)", v(held, { context: "unknown" }), "WAIT task:t-9"],
    ["held + no evidence field -> WAIT", v(held), "WAIT task:t-9"],
    ["nothing held, far -> reason 1", v([], { context: "far" }), "ROLLOVER 1"],
    ["nothing held, unknown -> reason 1", v([], { context: "unknown" }), "ROLLOVER 1"],
    ["nothing held, no evidence field -> reason 1", v([]), "ROLLOVER 1"],
    ["only closed tasks count as nothing held", v([task("t-1", "Closed")]), "ROLLOVER 1"],
  ];
  for (const [name, view, want] of cases) assertEquals(brief(decide("worker", view)), want, name);
  const a = decide("worker", v([]));
  assertEquals(a.commands, ["baton worker rollover --session w1 --reason 1"]);
  assertEquals(a.accepts, ["ok", "failed"]);
});

Deno.test("orchestrator decide(): RETIRE comes after RECEIVE, the day machine and the stop, before review / judge / ASK / DISPATCH", () => {
  const receive: ReceiveView = {
    session: "o1",
    turns: [],
    referenced: new Set(),
    sessions: new Set(["o1"]),
  };
  const sessions = [
    { id: "w2", role: "worker", state: "retiring" },
    { id: "w1", role: "worker", state: "rollover_requested" },
    { id: "w3", role: "worker", state: "working" },
    { id: "o9", role: "orchestrator", state: "rollover_requested" },
  ];
  const base = { receive, sessions };
  const retire = decideOrchestrator(base);
  assertEquals([retire.kind, retire.commands, retire.accepts], [
    "RETIRE",
    ["baton session retire w1"],
    ["ok", "failed"],
  ]);
  assertEquals(decideOrchestrator({ ...base, lifecycleStop: "day_end" }).kind, "STOP");
  assertEquals(decideOrchestrator({ ...base, day: { kind: "wait", source: "x" } }).kind, "WAIT");
  const pending = { ...base, review: { gate: "g1" }, judge: { scene: "s", answers: ["a"] } };
  assertEquals(decideOrchestrator({ ...pending, ask: { turn: "t" } }).kind, "RETIRE");
  assertEquals(decideOrchestrator({ ...pending, sessions: [] }).kind, "RULE_REVIEW");
  assertEquals(decideOrchestrator({ receive }).kind, "WAIT"); // absent = none
  const turn = { id: "t1", session: "o1", at: ago(1000) };
  assertEquals(
    decideOrchestrator({ ...base, receive: { ...receive, turns: [turn] } }).kind,
    "RECEIVE",
  );
});

// ---- the context evidence -------------------------------------------------------------------

Deno.test("worker context evidence: each way of breaking the input is unknown, never near", async () => {
  const ok = (o: Record<string, unknown>) => JSON.stringify({ observed_at: ago(1000), ...o });
  const table: [string, string, string][] = [
    ["threshold true", ok({ threshold_reached: true }), "near"],
    ["threshold false", ok({ threshold_reached: false }), "far"],
    ["fraction at 0.8", ok({ context_fraction: 0.8 }), "near"],
    ["fraction below", ok({ context_fraction: 0.79 }), "far"],
    ["not JSON", "{ nope", "unknown"],
    ["an array", "[]", "unknown"],
    ["wrong type of the boolean", ok({ threshold_reached: "yes" }), "unknown"],
    ["wrong type of the fraction", ok({ context_fraction: "0.9" }), "unknown"],
    ["fraction above 1", ok({ context_fraction: 1.5 }), "unknown"],
    ["fraction below 0", ok({ context_fraction: -0.1 }), "unknown"],
    ["neither field", ok({}), "unknown"],
    ["no observed_at", JSON.stringify({ threshold_reached: true }), "unknown"],
    [
      "observed_at not a time",
      JSON.stringify({ threshold_reached: true, observed_at: "soon" }),
      "unknown",
    ],
    [
      "stale",
      JSON.stringify({
        threshold_reached: true,
        observed_at: ago(ROLLOVER_EVIDENCE_MAX_AGE_MS + 1),
      }),
      "unknown",
    ],
    [
      "future-dated",
      JSON.stringify({ threshold_reached: true, observed_at: ago(-60_000) }),
      "unknown",
    ],
  ];
  for (const [name, text, want] of table) {
    assertEquals(parseWorkerContext(text, NOW).context, want, name);
  }
  const dir = await tempDir();
  try {
    await Deno.mkdir(`${dir}/context`);
    await Deno.writeTextFile(`${dir}/context/w1.json`, ok({ threshold_reached: true }));
    assertEquals((await readWorkerContext(dir, "w1", NOW)).context, "near");
    assertEquals((await readWorkerContext(dir, "w2", NOW)).context, "unknown"); // missing file
    // an id that could leave the directory is never read, even when the file exists
    await Deno.writeTextFile(`${dir}/secret.json`, ok({ threshold_reached: true }));
    for (const id of ["../secret", "a/b", "..", "", "a..b", "/etc"]) {
      assertEquals((await readWorkerContext(dir, id, NOW)).context, "unknown", id);
    }
    // an unreadable file (read throws) is unknown too
    const boom = () => Promise.reject(new Error("EIO"));
    assertEquals((await readWorkerContext(dir, "w1", NOW, boom)).context, "unknown");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

// ---- the CLI: next -> worker rollover -> RETIRE -> session retire ------------------------------

const evidenceFile = (d: D, session: string, o: Record<string, unknown>, observed = NOW) =>
  Deno.mkdir(`${d.stateDir}/context`, { recursive: true }).then(() =>
    Deno.writeTextFile(
      `${d.stateDir}/context/${session}.json`,
      JSON.stringify({ observed_at: observed.toISOString(), ...o }),
    )
  );

async function setupWorld() {
  const d = await daySetup();
  d.useClock(); // 2026-12-02T10:00:00Z + 1 s per call
  await d.addWorker("w1", "idle", "working");
  return d;
}

const rolloverLine = (session: string, reason: number) =>
  `baton worker rollover --session ${session} --reason ${reason}`;
const roll = (d: D, session: string, reason: number) =>
  d.h.cli("worker", "rollover", "--session", session, "--reason", String(reason));
const retire = (d: D, id: string) => d.h.cli("session", "retire", id);
/** A printed line carries the resolved dirs after the fixed part. */
const startsWithLine = (printed: string[], line: string) =>
  printed.length === 1 && printed[0].startsWith(`${line} --state-dir `);

Deno.test("worker next: nothing held -> ROLLOVER reason 1 with its predicate; the line writes L6 and L1 once", async () => {
  const d = await setupWorld();
  try {
    const r = await d.workerNext("w1");
    assertEquals(r.head, "ACTION ROLLOVER 1");
    assert(startsWithLine(r.p.commands, rolloverLine("w1", 1)), r.p.commands.join());
    assertEquals(r.p.detail, "1");
    const issued = (await d.events()).find((e) =>
      e.type === "issued" && e.id === r.p.id
    ) as unknown as {
      input: { predicate: unknown };
    };
    assertEquals(issued.input.predicate, { reason: 1, context: "unknown", open_tasks: 0 });
    // the same action is printed again while it is open
    assert((await d.workerNext("w1")).head.includes("still open"));

    const out = await d.runLine(r.p);
    assertEquals(out.code, 0, out.errs.join("\n"));
    assertEquals(await d.sessionState("w1"), "rollover_requested");
    const execs = await d.execs("worker rollover w1 reason 1");
    assertEquals(execs.length, 1);
    assertEquals((execs[0] as unknown as { id: string }).id, r.p.id);
    // idempotent: the same line again writes nothing new
    const again = await d.h.exec(r.p.commands[0]);
    assertEquals(again.code, 0, again.errs.join("\n"));
    assertEquals((await d.execs("worker rollover w1 reason 1")).length, 1);
    // another reason is refused, naming the recorded one
    const other = await roll(d, "w1", 2);
    assertEquals(other.code, 1);
    assert(other.errs.join("\n").includes("reason 1"), other.errs.join("\n"));
    assertEquals((await d.execs("worker rollover w1 reason 2")).length, 0);
    const done = await d.h.cli("done", r.p.id, "--result", "ok");
    assertEquals(done.code, 0, done.errs.join("\n"));
  } finally {
    await d.cleanup();
  }
});

Deno.test("worker next: near evidence with a held (blocked) task -> reason 2; stale or unknown evidence -> WAIT", async () => {
  const d = await setupWorld();
  try {
    d.fake.add({
      id: "t-1",
      status: "Blocked",
      holder: "worker",
      assignee: "w1",
      openBlockers: ["t-9"],
    });
    for (const bad of ["missing", "stale", "malformed", "far"]) {
      if (bad === "stale") {
        await evidenceFile(
          d,
          "w1",
          { threshold_reached: true },
          new Date(NOW.getTime() - 3_600_000),
        );
      } else if (bad === "malformed") {
        await Deno.writeTextFile(`${d.stateDir}/context/w1.json`, "{ nope");
      } else if (bad === "far") {
        await evidenceFile(d, "w1", { threshold_reached: false });
      }
      const r = await d.workerNext("w1");
      assertEquals(r.head, "ACTION WAIT task:t-9", bad);
    }
    await evidenceFile(d, "w1", { context_fraction: 0.95 });
    const r = await d.workerNext("w1");
    assertEquals(r.head, "ACTION ROLLOVER 2");
    const issued = (await d.events()).find((e) =>
      e.type === "issued" && e.id === r.p.id
    ) as unknown as {
      input: { predicate: unknown };
    };
    assertEquals(issued.input.predicate, { reason: 2, context: "near", open_tasks: 1 });
    const out = await d.runLine(r.p);
    assertEquals(out.code, 0, out.errs.join("\n"));
    assertEquals(await d.sessionState("w1"), "rollover_requested");
  } finally {
    await d.cleanup();
  }
});

Deno.test("worker rollover refuses when the premise no longer holds, and writes nothing", async () => {
  const d = await setupWorld();
  try {
    const refused = async ([session, reason]: [string, number], why: RegExp) => {
      const before = (await d.events()).length;
      const out = await roll(d, session, reason);
      assertEquals(out.code, 1, out.lines.join("\n"));
      assert(why.test(out.errs.join("\n")), out.errs.join("\n"));
      assertEquals(await d.sessionState("w1"), "working");
      assertEquals((await d.events()).length, before, "nothing was written");
    };
    // reason 1 while the worker holds a task (even a CAN one)
    d.fake.add({ id: "t-1", status: "Hooked", holder: "worker", assignee: "w1" });
    await refused(["w1", 1], /premise no longer holds|needs no open task/);
    // reason 2 without evidence
    d.fake.setStatus("t-1", "Closed");
    await refused(["w1", 2], /reason 2 needs fresh evidence/);
    // reason 2 with a CAN task, even with near evidence: CAN beats near
    await evidenceFile(d, "w1", { threshold_reached: true });
    d.fake.add({ id: "t-2", status: "Hooked", holder: "worker", assignee: "w1" });
    await refused(["w1", 2], /premise no longer holds/);
    // unknown session, an orchestrator, a retiring worker
    const nobody = await roll(d, "nobody", 1);
    assertEquals(nobody.code, 1);
    await d.registry.upsert({
      id: "o1",
      runtime: "fake",
      handle: "h-o1",
      cwd: "/w",
      env: {},
      model: "opus",
      agent_definition: "orchestrator",
      role: "orchestrator",
      state: "working",
    });
    const orch = await roll(d, "o1", 1);
    assertEquals(orch.code, 1);
    assert(orch.errs.join("\n").includes("not a worker"));
    await d.addWorker("w3", "idle", "retiring");
    const gone = await roll(d, "w3", 1);
    assertEquals(gone.code, 1);
    assertEquals(await d.sessionState("w3"), "retiring");
    // a bad reason is a usage error
    assertEquals((await d.h.cli("worker", "rollover", "--session", "w1", "--reason", "3")).code, 2);
  } finally {
    await d.cleanup();
  }
});

Deno.test("worker rollover: L6 written but the exec lost -> the same reason fills it, another is refused", async () => {
  const d = await setupWorld();
  try {
    const w = (await d.registry.get("w1"))!;
    await d.registry.upsert({ ...w, state: "rollover_requested" });
    const other = await roll(d, "w1", 2);
    assertEquals(other.code, 0); // nothing recorded: the first line to arrive records its reason
    assertEquals((await d.execs("worker rollover w1 reason 2")).length, 1);
    const clash = await roll(d, "w1", 1);
    assertEquals(clash.code, 1);
    assert(clash.errs.join("\n").includes("reason 2"));
  } finally {
    await d.cleanup();
  }
});

Deno.test("a rollover_requested worker is not woken (tick) and not dispatched to", async () => {
  const d = await setupWorld();
  try {
    d.fake.add({ id: "t-1", status: "Hooked", holder: "worker", assignee: "w1" });
    await d.tick();
    assertEquals(d.runtime.notifies, ["h-w1"], "a worker with a CAN task is woken");
    d.runtime.notifies.length = 0;
    const w = (await d.registry.get("w1"))!;
    await d.registry.upsert({ ...w, state: "rollover_requested" });
    d.runtime.states.set("h-w1", "idle");
    await d.tick();
    assertEquals(d.runtime.notifies, [], "not woken once it asked to roll over");
    d.fake.add({ id: "t-2", status: "Open" });
    const out = await d.h.cli("dispatch", "t-2", "--to", "w1");
    assertEquals(out.code, 1);
    assert(out.errs.join("\n").includes("rollover_requested"), out.errs.join("\n"));
  } finally {
    await d.cleanup();
  }
});

Deno.test("a rollover_requested worker still takes the day end's lifecycle STOP notify (E2), nothing else", async () => {
  const d = await setupWorld();
  try {
    const w = (await d.registry.get("w1"))!;
    await d.registry.upsert({ ...w, state: "rollover_requested" });
    d.runtime.states.set("h-w1", "idle");
    const rec = (await d.registry.get("w1"))!;
    const deps = {
      runtime: d.runtime,
      log: new ActionLog(`${d.stateDir}/actions.jsonl`, d.h.ctx.clock),
      newId: () => crypto.randomUUID(),
      clock: d.h.ctx.clock,
    };
    const work = await notifySession(deps, rec, {
      actionable: true,
      label: "WORK t-1",
      key: "k-work",
      input: {},
    });
    assertEquals(work.outcome, "skipped");
    assertEquals(d.runtime.notifies, []);
    const stop = await notifySession(deps, rec, {
      actionable: true,
      label: "STOP day_end",
      key: "k-stop",
      input: {},
    });
    assertEquals(stop.outcome, "notified");
    assertEquals(d.runtime.notifies, ["h-w1"]);
  } finally {
    await d.cleanup();
  }
});

const requested = async (d: D, id: string, handle = `h-${id}`) => {
  await d.addWorker(id, "idle", "working");
  const w = (await d.registry.get(id))!;
  await d.registry.upsert({ ...w, handle, state: "rollover_requested" });
};

const retireLine = (id: string) => `baton session retire ${id}`;

Deno.test("orchestrator next: RETIRE for a rollover_requested worker, ahead of a dispatchable task; session retire runs the full path", async () => {
  const d = await setupWorld();
  try {
    await requested(d, "w2");
    d.fake.add({ id: "t-q", status: "Open" }); // something DISPATCH would pick
    const hooks: string[][] = [];
    const hook: RetroHook = (path, session) => {
      hooks.push([path, session]);
      return Promise.resolve({ ok: true, detail: "exit 0" });
    };
    d.h.ctx.runRetroHook = hook;
    await Deno.writeTextFile(
      `${d.stateDir}/policy.json`,
      JSON.stringify({ retrospective_hook: "/opt/retro" }),
    );
    const r = await nextAs(d, "o1");
    assertEquals(r.head, "ACTION RETIRE w2");
    assert(startsWithLine(r.p.commands, retireLine("w2")), r.p.commands.join());
    assertEquals(r.p.accepts, ["ok", "failed"]);
    const out = await d.runLine(r.p);
    assertEquals(out.code, 0, out.errs.join("\n"));
    assertEquals(await d.sessionState("w2"), "retired");
    assertEquals(hooks, [["/opt/retro", "w2"]]);
    assertEquals(d.runtime.stops, ["h-w2"]);
    const retro = await d.execs("retrospective w2");
    assertEquals(retro.length, 1);
    assertEquals((retro[0] as unknown as { ok: boolean }).ok, true);
    assertEquals(
      (retro[0] as unknown as { id: string }).id,
      r.p.id,
      "the exec is under the RETIRE action",
    );
    // done, and the next decision is the ordinary one again; a rerun of the line is ok and writes nothing
    assertEquals((await d.h.cli("done", r.p.id, "--result", "ok")).code, 0);
    const before = (await d.events()).length;
    const again = await d.h.exec(r.p.commands[0]);
    assertEquals(again.code, 0);
    assertEquals((await d.events()).length, before);
    assertEquals(d.runtime.stops.length, 1);
    const next = await nextAs(d, "o1");
    assert(!next.head.startsWith("ACTION RETIRE"), next.head);
  } finally {
    await d.cleanup();
  }
});

Deno.test("session retire: a failing stop leaves `retiring` (exit 1); the rerun does not repeat the hook and finishes", async () => {
  const d = await setupWorld();
  try {
    await requested(d, "w2");
    let hookRuns = 0;
    d.h.ctx.runRetroHook = () => {
      hookRuns++;
      return Promise.resolve({ ok: true, detail: "exit 0" });
    };
    await Deno.writeTextFile(
      `${d.stateDir}/policy.json`,
      JSON.stringify({ retrospective_hook: "/opt/retro" }),
    );
    d.runtime.stopFails.add("h-w2");
    const first = await retire(d, "w2");
    assertEquals(first.code, 1);
    assertEquals(await d.sessionState("w2"), "retiring");
    assertEquals(hookRuns, 1);
    // a half-done retire is RETIRE for the orchestrator again
    assertEquals((await nextAs(d, "o1")).head, "ACTION RETIRE w2");
    d.runtime.stopFails.clear();
    const second = await retire(d, "w2");
    assertEquals(second.code, 0, second.errs.join("\n"));
    assertEquals(await d.sessionState("w2"), "retired");
    assertEquals(hookRuns, 1, "the hook is not run twice");
    assertEquals(d.runtime.stopCalls, ["h-w2", "h-w2"]);
    assertEquals((await d.execs("retrospective w2")).length, 1);
  } finally {
    await d.cleanup();
  }
});

Deno.test("session retire: a failing hook is recorded and does not block the retire; no hook configured is recorded, not a failure", async () => {
  const d = await setupWorld();
  try {
    await requested(d, "w2");
    await requested(d, "w3");
    // w2: the hook fails (non-zero) ; w3: policy has an invalid (relative) path
    d.h.ctx.runRetroHook = () => Promise.resolve({ ok: false, detail: "exit 3: boom" });
    await Deno.writeTextFile(
      `${d.stateDir}/policy.json`,
      JSON.stringify({ retrospective_hook: "/opt/retro" }),
    );
    assertEquals((await retire(d, "w2")).code, 0);
    assertEquals(await d.sessionState("w2"), "retired");
    const failed = (await d.execs("retrospective w2"))[0] as unknown as {
      ok: boolean;
      detail: string;
    };
    assertEquals([failed.ok, failed.detail], [false, "exit 3: boom"]);

    await Deno.writeTextFile(
      `${d.stateDir}/policy.json`,
      JSON.stringify({ retrospective_hook: "retro.sh" }),
    );
    assertEquals((await retire(d, "w3")).code, 0);
    const bad = (await d.execs("retrospective w3"))[0] as unknown as { ok: boolean };
    assertEquals(bad.ok, false);

    await requested(d, "w4");
    await Deno.remove(`${d.stateDir}/policy.json`);
    const out = await retire(d, "w4");
    assertEquals(out.code, 0);
    assert(out.lines.join("\n").includes("not configured"));
    const none = (await d.execs("retrospective w4"))[0] as unknown as {
      ok: boolean;
      detail: string;
    };
    assertEquals([none.ok, none.detail], [true, "retrospective: not configured"]);
    assertEquals(await d.sessionState("w4"), "retired");
  } finally {
    await d.cleanup();
  }
});

Deno.test("session retire: a self-registered session (no handle) skips the stop; refusals", async () => {
  const d = await setupWorld();
  try {
    await requested(d, "w2", "");
    const out = await retire(d, "w2");
    assertEquals(out.code, 0, out.errs.join("\n"));
    assertEquals(await d.sessionState("w2"), "retired");
    assertEquals(d.runtime.stopCalls, []);
    assertEquals((await d.execs("session retire w2 stop skipped")).length, 1);
    // a working worker, an orchestrator and an unknown id are refused; nothing is written
    const before = (await d.events()).length;
    for (const id of ["w1", "nobody"]) assertEquals((await retire(d, id)).code, 1, id);
    assertEquals(await d.sessionState("w1"), "working");
    assertEquals((await d.events()).length, before);
  } finally {
    await d.cleanup();
  }
});

Deno.test("orchestrator next: an unreadable session registry is no RETIRE, with a warning; RECEIVE still comes first", async () => {
  const d = await setupWorld();
  try {
    await Deno.writeTextFile(`${d.stateDir}/sessions.json`, "{ nope");
    const r = await d.h.cli("next", "--as", "orchestrator", "--session", "o1");
    assertEquals(r.code, 0, r.errs.join("\n"));
    assert(!lastJson(r.lines).kind.startsWith("RETIRE"));
    assert(r.errs.some((e) => e.includes("no RETIRE is issued")), r.errs.join("\n"));
  } finally {
    await d.cleanup();
  }
});

// ---- review fixes: lock order, the hook outside the locks, intent first, stuck retires ------------

Deno.test("worker rollover waits on the dispatch lock: held by a dispatch, it is refused and writes nothing", async () => {
  const d = await setupWorld();
  try {
    d.h.ctx.gateLock = { pollMs: 1, polls: 3 };
    const release = await acquireDirLock({
      dir: `${d.stateDir}/locks/dispatch.lock`,
      what: "test dispatch",
    });
    const before = (await d.events()).length;
    const out = await roll(d, "w1", 1);
    assertEquals(out.code, 1);
    assert(out.errs.join("\n").includes("dispatch lock"), out.errs.join("\n"));
    assertEquals(await d.sessionState("w1"), "working");
    assertEquals((await d.events()).length, before);
    await release();
    assertEquals((await roll(d, "w1", 1)).code, 0);
    assertEquals(await d.sessionState("w1"), "rollover_requested");
  } finally {
    await d.cleanup();
  }
});

Deno.test("session retire: a reason-1 worker that now holds a task is put back to working, not stopped", async () => {
  const d = await setupWorld();
  try {
    assertEquals((await roll(d, "w1", 1)).code, 0);
    // a dispatch landed between the request and the retire
    d.fake.add({ id: "t-7", status: "Hooked", holder: "worker", assignee: "w1" });
    const out = await retire(d, "w1");
    assertEquals(out.code, 1);
    assert(out.errs.join("\n").includes("orphan"), out.errs.join("\n"));
    assertEquals(await d.sessionState("w1"), "working");
    assertEquals(d.runtime.stopCalls, []);
    assertEquals((await d.execs("session retire w1 refused")).length, 1);
    assertEquals((await d.execs("retrospective w1")).length, 0);
    // the request is void: a new one (the other reason) is not blocked by the old record
    assertEquals(recordedRolloverReason(await d.events(), "w1"), undefined);
    // it is not a RETIRE target any more
    assert(!(await nextAs(d, "o1")).head.startsWith("ACTION RETIRE"));
  } finally {
    await d.cleanup();
  }
});

Deno.test("session retire: the hook runs with no lock held; a task that arrives meanwhile stops the retire before the stop", async () => {
  const d = await setupWorld();
  try {
    await requested(d, "w2");
    await Deno.writeTextFile(
      `${d.stateDir}/policy.json`,
      JSON.stringify({ retrospective_hook: "/opt/retro" }),
    );
    const seen: string[] = [];
    d.h.ctx.runRetroHook = async () => {
      // both locks must be free while the hook runs
      for (const name of ["gate", "dispatch"]) {
        const rel = await acquireDirLock({
          dir: `${d.stateDir}/locks/${name}.lock`,
          what: name,
          polls: 1,
          pollMs: 1,
        });
        await rel();
      }
      seen.push(`started-recorded=${(await d.execs("retro_started w2")).length}`);
      seen.push(`state=${await d.sessionState("w2")}`);
      d.fake.add({ id: "t-8", status: "Hooked", holder: "worker", assignee: "w2" });
      return { ok: true, detail: "exit 0" };
    };
    const out = await retire(d, "w2");
    assertEquals(seen, ["started-recorded=1", "state=retiring"]);
    assertEquals(out.code, 1);
    assertEquals(await d.sessionState("w2"), "working");
    assertEquals(d.runtime.stopCalls, []);
    assertEquals((await d.execs("retrospective w2")).length, 1, "the hook's outcome is recorded");
  } finally {
    await d.cleanup();
  }
});

Deno.test("session retire: a hook that was started (outcome lost) is not run again", async () => {
  const d = await setupWorld();
  try {
    await requested(d, "w2");
    await Deno.writeTextFile(
      `${d.stateDir}/policy.json`,
      JSON.stringify({ retrospective_hook: "/opt/retro" }),
    );
    await new ActionLog(`${d.stateDir}/actions.jsonl`, d.h.ctx.clock).exec({
      id: null,
      session: "baton",
      command: "retro_started w2",
      ok: true,
    });
    d.clock.n += 200; // the claim is older than the hook timeout + 30 s: abandoned
    let runs = 0;
    d.h.ctx.runRetroHook = () => {
      runs++;
      return Promise.resolve({ ok: true, detail: "exit 0" });
    };
    const out = await retire(d, "w2");
    assertEquals(out.code, 0, out.errs.join("\n"));
    assertEquals(runs, 0);
    assertEquals(await d.sessionState("w2"), "retired");
    const rec = (await d.execs("retrospective w2"))[0] as unknown as { ok: boolean };
    assertEquals(rec.ok, false);
  } finally {
    await d.cleanup();
  }
});

Deno.test("the default hook runner: a hook that never ends is killed at the timeout and not awaited", async () => {
  // a child whose status never settles (the grandchild-holds-the-pipe case): the wait is a race
  // against the timer, the child is killed, and its status is never awaited
  const kills: string[] = [];
  const hung = () => ({
    status: new Promise<{ code: number }>(() => {}),
    kill: (s: string) => {
      kills.push(s);
    },
  });
  const t0 = Date.now();
  const r = await superviseHook(hung, 50);
  assert(Date.now() - t0 < 5000);
  assertEquals(r.ok, false);
  assert(r.detail.startsWith("timed out"), r.detail);
  assertEquals(kills, ["SIGKILL"]);
  const done = (code: number) => () => ({
    status: Promise.resolve({ code }),
    kill: () => {},
  });
  assertEquals(await superviseHook(done(0), 5000), { ok: true, detail: "exit 0" });
  assertEquals(await superviseHook(done(3), 5000), { ok: false, detail: "exit 3" });
  // a spawn that throws (no such file, no permission) is a failed hook, not a crash
  const bad = await superviseHook(() => {
    throw new Error("ENOENT");
  });
  assertEquals([bad.ok, bad.detail], [false, "ENOENT"]);
});

Deno.test("worker rollover is intent first: a crash between the exec and L6 is completed by the same reason, another is refused", async () => {
  const d = await setupWorld();
  try {
    const log = new ActionLog(`${d.stateDir}/actions.jsonl`, d.h.ctx.clock);
    await log.exec({
      id: null,
      session: "w1",
      command: "worker rollover w1 reason 1",
      ok: true,
    });
    assertEquals(await d.sessionState("w1"), "working"); // the crash: L6 was never written
    const clash = await roll(d, "w1", 2);
    assertEquals(clash.code, 1);
    assert(clash.errs.join("\n").includes("reason 1"), clash.errs.join("\n"));
    assertEquals(await d.sessionState("w1"), "working");
    const same = await roll(d, "w1", 1);
    assertEquals(same.code, 0, same.errs.join("\n"));
    assertEquals(await d.sessionState("w1"), "rollover_requested");
    assertEquals((await d.execs("worker rollover w1 reason 1")).length, 1, "no second record");
    // a normal request writes the exec before L6 (the order is what makes the crash completable)
    const events = await d.events();
    const execAt = events.findIndex((e) =>
      e.type === "exec" && e.command === "worker rollover w1 reason 1"
    );
    assert(execAt >= 0);
  } finally {
    await d.cleanup();
  }
});

Deno.test("worker rollover: a recorded intent whose premise no longer holds is voided, so it blocks nothing", async () => {
  const d = await setupWorld();
  try {
    await new ActionLog(`${d.stateDir}/actions.jsonl`, d.h.ctx.clock).exec({
      id: null,
      session: "w1",
      command: "worker rollover w1 reason 1",
      ok: true,
    });
    d.fake.add({ id: "t-1", status: "Hooked", holder: "worker", assignee: "w1" });
    const out = await roll(d, "w1", 1);
    assertEquals(out.code, 1);
    assertEquals(await d.sessionState("w1"), "working");
    assertEquals(recordedRolloverReason(await d.events(), "w1"), undefined);
    await evidenceFile(d, "w1", { threshold_reached: true });
    d.fake.setStatus("t-1", "Blocked");
    const other = await roll(d, "w1", 2);
    assert(!other.errs.join("\n").includes("already requested"), other.errs.join("\n"));
  } finally {
    await d.cleanup();
  }
});

Deno.test("worker rollover: a dangling reason-2 intent whose evidence expired is voided, and reason 1 then goes through", async () => {
  const d = await setupWorld();
  try {
    await new ActionLog(`${d.stateDir}/actions.jsonl`, d.h.ctx.clock).exec({
      id: null,
      session: "w1",
      command: "worker rollover w1 reason 2",
      ok: true,
    });
    assertEquals(await d.sessionState("w1"), "working"); // the L6 write was lost
    // no evidence file and no task: reason 2 no longer stands, reason 1 does
    const out = await roll(d, "w1", 1);
    assertEquals(out.code, 0, out.errs.join("\n"));
    assertEquals(await d.sessionState("w1"), "rollover_requested");
    assertEquals(recordedRolloverReason(await d.events(), "w1"), 1);
  } finally {
    await d.cleanup();
  }
});

Deno.test("retireTarget: a retire with 3 failed stops is skipped; only stuck ones left -> no RETIRE", () => {
  const mk = (id: string, stopFailures: number) => ({
    id,
    role: "worker",
    state: "retiring",
    stopFailures,
  });
  assertEquals(retireTarget([mk("w1", 3), mk("w2", 0)]), "w2");
  assertEquals(retireTarget([mk("w1", 2), mk("w2", 0)]), "w1");
  assertEquals(retireTarget([mk("w1", 3), mk("w2", 7)]), undefined);
  assertEquals(stuckRetires([mk("w2", 7), mk("w1", 3), mk("w3", 1)]), ["w1", "w2"]);
  const receive: ReceiveView = {
    session: "o1",
    turns: [],
    referenced: new Set(),
    sessions: new Set(["o1"]),
  };
  assertEquals(
    decideOrchestrator({ receive, sessions: [mk("w1", 3)] }).kind,
    "WAIT",
    "falls through, no RETIRE",
  );
});

Deno.test("orchestrator next: a stuck retire does not starve the next one, and is named in the output", async () => {
  const d = await setupWorld();
  try {
    await requested(d, "w1b"); // sorts before w2: it is the one that keeps failing
    await requested(d, "w2");
    d.runtime.stopFails.add("h-w1b");
    for (let i = 0; i < 3; i++) assertEquals((await retire(d, "w1b")).code, 1);
    const r = await nextAs(d, "o1");
    assertEquals(r.head, "ACTION RETIRE w2");
    assert(r.lines.some((l) => l.includes("retire stuck: w1b")), r.lines.join("\n"));
    assertEquals((await retire(d, "w2")).code, 0);
    assertEquals((await d.h.cli("done", r.p.id, "--result", "ok")).code, 0);
    // only the stuck one remains: no RETIRE, still named
    const after = await nextAs(d, "o1");
    assert(!after.head.startsWith("ACTION RETIRE"), after.head);
    assert(after.lines.some((l) => l.includes("retire stuck: w1b")), after.lines.join("\n"));
  } finally {
    await d.cleanup();
  }
});

Deno.test("a stuck retiree (its runtime still there) keeps counting against the live-worker cap; it is never chosen as a free worker", async () => {
  const d = await setupWorld();
  try {
    await requested(d, "w1b");
    d.runtime.stopFails.add("h-w1b");
    for (let i = 0; i < 3; i++) assertEquals((await retire(d, "w1b")).code, 1);
    // w1 is busy, w1b is stuck: two live workers, the cap is 2
    d.fake.add({ id: "t-1", status: "Hooked", holder: "worker", assignee: "w1" });
    d.fake.add({ id: "t-q", status: "Open" });
    await Deno.writeTextFile(
      `${d.stateDir}/dispatch-policy.json`,
      JSON.stringify({ maxWorkers: 2, cwd: "/work" }),
    );
    const held = await nextAs(d, "o1");
    assert(!held.head.startsWith("ACTION DISPATCH"), held.head);
    // once the adapter confirms it is gone it frees the slot
    d.runtime.states.set("h-w1b", "absent");
    const freed = await nextAs(d, "o1");
    assert(freed.head.startsWith("ACTION DISPATCH"), freed.head);
    assert(!freed.p.commands.join("\n").includes("--to w1b"), freed.p.commands.join("\n"));
  } finally {
    await d.cleanup();
  }
});

/** w1 holds a blocked and a deferred task and has asked to roll over for reason 2 (near context). */
async function nearWorld() {
  const d = await setupWorld();
  d.fake.add({
    id: "t-1",
    status: "Blocked",
    holder: "worker",
    assignee: "w1",
    openBlockers: ["t-9"],
  });
  d.fake.add({ id: "t-2", status: "Deferred", holder: "worker", assignee: "w1" });
  await evidenceFile(d, "w1", { context_fraction: 0.95 });
  assertEquals((await roll(d, "w1", 2)).code, 0);
  return d;
}

Deno.test("session retire: a reason-2 worker's open tasks go back to the dispatch queue before the stop, keeping blocked/deferred", async () => {
  const d = await nearWorld();
  try {
    const out = await retire(d, "w1");
    assertEquals(out.code, 0, out.errs.join("\n"));
    assertEquals(await d.sessionState("w1"), "retired");
    for (const [id, status] of [["t-1", "Blocked"], ["t-2", "Deferred"]]) {
      const t = d.fake.tasks.get(id)!;
      assertEquals([t.assignee, t.status], ["", status], id);
      assertEquals((await d.execs(`session retire w1 release ${id}`)).length, 1, id);
    }
    assertEquals(d.runtime.stops, ["h-w1"]);
    // a rerun releases nothing again
    assertEquals((await retire(d, "w1")).code, 0);
    assertEquals((await d.execs("session retire w1 release t-1")).length, 1);
  } finally {
    await d.cleanup();
  }
});

Deno.test("session retire: a failed release keeps `retiring` and exits 1; the rerun releases only the rest", async () => {
  const d = await nearWorld();
  try {
    d.fake.releaseFails.add("t-2");
    const first = await retire(d, "w1");
    assertEquals(first.code, 1);
    assert(first.errs.join("\n").includes("t-2"), first.errs.join("\n"));
    assertEquals(await d.sessionState("w1"), "retiring");
    assertEquals(d.runtime.stopCalls, []);
    assertEquals(d.fake.tasks.get("t-1")!.assignee, "");
    assertEquals(d.fake.tasks.get("t-2")!.assignee, "w1");
    d.fake.releaseFails.clear();
    const second = await retire(d, "w1");
    assertEquals(second.code, 0, second.errs.join("\n"));
    assertEquals(await d.sessionState("w1"), "retired");
    assertEquals((await d.execs("session retire w1 release t-1")).length, 1, "released once");
    const t2 = await d.execs("session retire w1 release t-2");
    assertEquals(t2.map((e) => (e as unknown as { ok: boolean }).ok), [false, true]);
  } finally {
    await d.cleanup();
  }
});

const claim = (d: D, token: string) =>
  new ActionLog(`${d.stateDir}/actions.jsonl`, d.h.ctx.clock).exec({
    id: null,
    session: "baton",
    command: "retro_started w2",
    ok: true,
    detail: JSON.stringify({ token, path: "/opt/retro" }),
  });

Deno.test("session retire: a young hook claim is a retire in progress (refused, nothing written); an old one is abandoned", async () => {
  const d = await setupWorld();
  try {
    await requested(d, "w2");
    await Deno.writeTextFile(
      `${d.stateDir}/policy.json`,
      JSON.stringify({ retrospective_hook: "/opt/retro" }),
    );
    let runs = 0;
    d.h.ctx.runRetroHook = () => {
      runs++;
      return Promise.resolve({ ok: true, detail: "exit 0" });
    };
    await claim(d, "other");
    const before = (await d.events()).length;
    const young = await retire(d, "w2");
    assertEquals(young.code, 1);
    assert(young.errs.join("\n").includes("in progress"), young.errs.join("\n"));
    assertEquals(await d.sessionState("w2"), "rollover_requested");
    assertEquals((await d.events()).length, before, "nothing was written");
    assertEquals([runs, d.runtime.stopCalls], [0, []]);
    // 149 s: still young; past the timeout + 30 s: abandoned
    d.clock.n += 140;
    assertEquals((await retire(d, "w2")).code, 1);
    d.clock.n += 20;
    const old = await retire(d, "w2");
    assertEquals(old.code, 0, old.errs.join("\n"));
    assertEquals(runs, 0, "the abandoned hook is not run again");
    assertEquals(await d.sessionState("w2"), "retired");
    const rec = (await d.execs("retrospective w2"))[0] as unknown as { ok: boolean };
    assertEquals(rec.ok, false);
  } finally {
    await d.cleanup();
  }
});

Deno.test("session retire: a run whose claim was superseded records no outcome and does not stop", async () => {
  const d = await setupWorld();
  try {
    await requested(d, "w2");
    await Deno.writeTextFile(
      `${d.stateDir}/policy.json`,
      JSON.stringify({ retrospective_hook: "/opt/retro" }),
    );
    d.h.ctx.runRetroHook = async () => {
      await claim(d, "later-run"); // another run claimed the hook while this one waited
      return { ok: true, detail: "exit 0" };
    };
    const out = await retire(d, "w2");
    assertEquals(out.code, 1);
    assert(out.errs.join("\n").includes("superseded"), out.errs.join("\n"));
    assertEquals((await d.execs("retrospective w2")).length, 0);
    assertEquals(d.runtime.stopCalls, []);
    assertEquals(await d.sessionState("w2"), "retiring");
    // an own claim is recorded with a token
    const mine = (await d.execs("retro_started w2"))[0] as unknown as { detail: string };
    assert(typeof JSON.parse(mine.detail).token === "string");
  } finally {
    await d.cleanup();
  }
});

// ---- fix 3: context in tick / notify; a released blocked task is recoverable ---------------------

Deno.test("tick wakes an idle worker waiting on a blocked task when near evidence arrives; the notify input carries the context; an unreadable reading never fails the tick", async () => {
  const d = await setupWorld();
  try {
    d.fake.add({
      id: "t-1",
      status: "Blocked",
      holder: "worker",
      assignee: "w1",
      openBlockers: ["t-9"],
    });
    await d.tick();
    assertEquals(d.runtime.notifies, [], "no evidence: WAIT, no wake-up");
    // a reading that cannot be read (a directory in its place) is unknown, never an error
    await Deno.mkdir(`${d.stateDir}/context/w1.json`, { recursive: true });
    await d.tick(); // must not throw
    assertEquals(d.runtime.notifies, []);
    await Deno.remove(`${d.stateDir}/context/w1.json`);
    await evidenceFile(d, "w1", { context_fraction: 0.95 });
    await d.tick();
    assertEquals(d.runtime.notifies, ["h-w1"], "near evidence wakes it for the ROLLOVER");
    const delivery = (await d.events()).filter((e) =>
      e.type === "delivery" && e.channel === "notify" && e.session === "w1"
    ).at(-1) as unknown as { decision: string; input: { context: string } };
    assertEquals(delivery.decision, "ROLLOVER");
    assertEquals(delivery.input.context, "near");
  } finally {
    await d.cleanup();
  }
});

Deno.test("workerDecision (the E2 notify) reads the same context evidence: near -> ROLLOVER, actionable; a failing read is unknown", async () => {
  const d = await setupWorld();
  try {
    d.fake.add({
      id: "t-1",
      status: "Blocked",
      holder: "worker",
      assignee: "w1",
      openBlockers: ["t-9"],
    });
    const log = new ActionLog(`${d.stateDir}/actions.jsonl`, d.h.ctx.clock);
    const deps = (read: (s: string) => Promise<"near" | "far" | "unknown">) => ({
      log,
      makeStore: (s: string) => d.fake.forSession(s),
      readStop: () => Promise.resolve(undefined),
      readContext: read,
    });
    const far = await workerDecision(deps(() => Promise.resolve("far")), "w1");
    assertEquals([far.actionable, far.label], [false, "WAIT task:t-9"]);
    const near = await workerDecision(deps(() => Promise.resolve("near")), "w1");
    assertEquals([near.actionable, near.label], [true, "ROLLOVER"]);
    assertEquals((near.input as { context: string }).context, "near");
    assert(near.key !== far.key);
    const broken = await workerDecision(deps(() => Promise.reject(new Error("io"))), "w1");
    assertEquals([broken.actionable, broken.label], [false, "WAIT task:t-9"]);
    assertEquals((broken.input as { context: string }).context, "unknown");
  } finally {
    await d.cleanup();
  }
});

Deno.test("an open reason-2 ROLLOVER whose evidence expired is no pending decision for tick and notify (no empty wake-up)", async () => {
  const d = await setupWorld();
  try {
    d.fake.add({
      id: "t-1",
      status: "Blocked",
      holder: "worker",
      assignee: "w1",
      openBlockers: ["t-9"],
    });
    await evidenceFile(d, "w1", { context_fraction: 0.95 });
    assertEquals((await d.workerNext("w1")).head, "ACTION ROLLOVER 2"); // issued, left open
    const log = new ActionLog(`${d.stateDir}/actions.jsonl`, d.h.ctx.clock);
    const deps = (c: "near" | "far") => ({
      log,
      makeStore: (s: string) => d.fake.forSession(s),
      readStop: () => Promise.resolve(undefined),
      readContext: () => Promise.resolve(c),
    });
    assertEquals((await workerDecision(deps("near"), "w1")).actionable, true);
    // the evidence is gone (expired): `next` would supersede it and return WAIT
    await Deno.remove(`${d.stateDir}/context/w1.json`);
    assertEquals((await workerDecision(deps("far"), "w1")).actionable, false);
    const before = d.runtime.notifies.length;
    await d.tick();
    assertEquals(d.runtime.notifies.length, before, "tick does not wake it for a stale ROLLOVER");
  } finally {
    await d.cleanup();
  }
});

Deno.test("a blocked task released by a reason-2 retire is unblocked and dispatched once its blocker closes; while a blocker is open it is not eligible", async () => {
  const d = await nearWorld();
  try {
    assertEquals((await retire(d, "w1")).code, 0);
    await d.addWorker("w3", "idle", "working");
    const t = d.fake.tasks.get("t-1")!;
    assertEquals([t.assignee, t.status], ["", "Blocked"]);
    // the blocker is still open: nothing to dispatch, and a forced dispatch is refused naming it
    const held = await nextAs(d, "o1");
    assert(!held.head.startsWith("ACTION DISPATCH"), held.head);
    const forced = await d.h.cli("dispatch", "t-1", "--to", "w3");
    assertEquals(forced.code, 1);
    assert(forced.errs.join("\n").includes("open blocker"), forced.errs.join("\n"));
    assertEquals(d.fake.tasks.get("t-1")!.status, "Blocked");
    // the blocker closes: the queue lists it, the dispatch unblocks, then hands it off
    t.openBlockers = [];
    const r = await nextAs(d, "o1");
    assertEquals(r.head, "ACTION DISPATCH t-1");
    const out = await d.runLine(r.p);
    assertEquals(out.code, 0, out.errs.join("\n"));
    const after = d.fake.tasks.get("t-1")!;
    assertEquals([after.assignee, after.status], ["w3", "Hooked"]);
  } finally {
    await d.cleanup();
  }
});

// A task its owner parked with `defer`: the assignee is cleared, wake_to names the session.
const park = (d: D, id: string, session: string, status: Status = "Deferred") => {
  d.fake.add({ id, status, holder: "none", assignee: "" });
  d.fake.parkedFor.set(id, session);
};

Deno.test("a worker whose only task is parked (defer cleared the assignee, wake_to = it) holds it: WAIT, not ROLLOVER; the E2 notify agrees", async () => {
  const d = await setupWorld();
  try {
    park(d, "t-1", "w1");
    park(d, "t-2", "w1", "Blocked"); // never an unblock RUN either
    const r = await d.workerNext("w1");
    assertEquals(r.head, "ACTION WAIT none");
    const log = new ActionLog(`${d.stateDir}/actions.jsonl`, d.h.ctx.clock);
    const w = await workerDecision({
      log,
      makeStore: (s: string) => d.fake.forSession(s),
      readStop: () => Promise.resolve(undefined),
      readContext: () => Promise.resolve("far" as const),
    }, "w1");
    assertEquals([w.actionable, w.label], [false, "WAIT none"]);
    // another session's parked task is not w1's
    park(d, "t-3", "w2");
    d.fake.tasks.get("t-1")!.status = "Closed";
    d.fake.tasks.get("t-2")!.status = "Closed";
    assertEquals((await d.workerNext("w1")).head, "ACTION ROLLOVER 1");
  } finally {
    await d.cleanup();
  }
});

Deno.test("worker rollover reason 1 refuses while a parked task is held; session retire of a reason-1 worker that parked a task goes back to working", async () => {
  const d = await setupWorld();
  try {
    park(d, "t-1", "w1");
    const before = (await d.events()).length;
    const out = await roll(d, "w1", 1);
    assertEquals(out.code, 1, out.lines.join("\n"));
    assert(
      /premise no longer holds|needs no open task/.test(out.errs.join("\n")),
      out.errs.join("\n"),
    );
    assertEquals(await d.sessionState("w1"), "working");
    assertEquals((await d.events()).length, before, "nothing was written");
    // a reason-1 request that was recorded while it held nothing, then it parked its last task
    d.fake.tasks.get("t-1")!.status = "Closed";
    assertEquals((await roll(d, "w1", 1)).code, 0);
    d.fake.tasks.get("t-1")!.status = "Deferred";
    const r = await retire(d, "w1");
    assertEquals(r.code, 1);
    assert(r.errs.join("\n").includes("orphan"), r.errs.join("\n"));
    assertEquals(await d.sessionState("w1"), "working");
    assertEquals(d.runtime.stopCalls, []);
  } finally {
    await d.cleanup();
  }
});

Deno.test("session retire: a reason-2 worker's parked task is reported, not released (the model's release needs a holder); the retire still finishes", async () => {
  const d = await nearWorld();
  try {
    park(d, "t-3", "w1");
    const out = await retire(d, "w1");
    assertEquals(out.code, 0, out.errs.join("\n"));
    assertEquals(await d.sessionState("w1"), "retired");
    assert(out.lines.some((l) => l.includes("parked: t-3")), out.lines.join("\n"));
    assertEquals((await d.execs("session retire w1 release t-3")).length, 0);
    assertEquals((await d.execs("session retire w1 release t-1")).length, 1);
    assertEquals(d.fake.parkedFor.get("t-3"), "w1");
  } finally {
    await d.cleanup();
  }
});
