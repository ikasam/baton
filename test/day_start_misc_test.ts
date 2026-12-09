// Child 7 PR B, the rest: L6 registration of the orchestrator, the return RECEIVE's windows, the
// legacy `return`, the S4 reader, and the notify guard for a self-registered session. No bd.

import { assert, assertEquals } from "./deps.ts";
import { daySetup } from "./day_support.ts";
import { dayEnd, nextAs } from "./day_start_support.ts";
import { ensureOrchestrator } from "../src/day/start.ts";
import { legalAll, legalPhase, legalWorker, type WorkerFact } from "../src/day/projection.ts";
import { defaultDay } from "../src/day/state.ts";
import { readTimed } from "../src/day/timed.ts";
import { SessionRegistry } from "../src/log/sessions.ts";
import type { BdRunner } from "../src/store/beads.ts";
import { tempDir } from "./scratch_db.ts";

Deno.test("L6 registration of the orchestrator: created once, never overwrites a handle, runtime or env", async () => {
  const dir = await tempDir();
  try {
    const registry = new SessionRegistry(`${dir}/sessions.json`);
    assertEquals(
      await ensureOrchestrator({ registry, claudeSessionId: "c-1", cwd: "/work" }, "o2"),
      "created",
    );
    const made = (await registry.get("o2"))!;
    assertEquals(
      [made.role, made.state, made.handle, made.runtime, made.env, made.cwd],
      ["orchestrator", "working", "", "self", { CLAUDE_SESSION_ID: "c-1" }, "/work"],
    );
    assertEquals(await ensureOrchestrator({ registry, claudeSessionId: "c-1" }, "o2"), "kept");
    // a self-registered orchestrator follows its process: a new Claude id replaces the old one
    assertEquals(await ensureOrchestrator({ registry, claudeSessionId: "c-2" }, "o2"), "updated");
    assertEquals((await registry.get("o2"))!.env, { CLAUDE_SESSION_ID: "c-2" });
    assertEquals(await ensureOrchestrator({ registry }, "o2"), "kept"); // no id given: untouched
    // a record that exists keeps its adapter handle and env; only a missing Claude id is added
    await registry.upsert({
      id: "o3",
      runtime: "herdr",
      handle: "pane-7",
      cwd: "/w",
      env: { BEADS_DIR: "/x" },
      model: "opus",
      agent_definition: "orchestrator",
      role: "orchestrator",
      state: "starting",
    });
    assertEquals(await ensureOrchestrator({ registry, claudeSessionId: "c-9" }, "o3"), "updated");
    const kept = (await registry.get("o3"))!;
    assertEquals(
      [kept.handle, kept.runtime, kept.env, kept.state],
      ["pane-7", "herdr", { BEADS_DIR: "/x", CLAUDE_SESSION_ID: "c-9" }, "working"],
    );
    // a worker record of that name is not an orchestrator
    await registry.upsert({ ...kept, id: "w9", role: "worker" });
    let threw = false;
    try {
      await ensureOrchestrator({ registry }, "w9");
    } catch {
      threw = true;
    }
    assert(threw);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("the orchestrator's own `next` records CLAUDE_CODE_SESSION_ID (what Claude Code sets) as its Claude id", async () => {
  const d = await daySetup();
  try {
    const base = d.h.ctx.env;
    d.h.ctx.env = (n) => n === "CLAUDE_CODE_SESSION_ID" ? "claude-code-uuid" : base(n);
    await dayEnd(d);
    await nextAs(d, "o2");
    assertEquals((await d.registry.get("o2"))!.env.CLAUDE_SESSION_ID, "claude-code-uuid");
  } finally {
    await d.cleanup();
  }
  // the same with `--as=orchestrator` and the options in another order (decided on the parse)
  const e = await daySetup();
  try {
    const base = e.h.ctx.env;
    e.h.ctx.env = (n) => n === "CLAUDE_CODE_SESSION_ID" ? "claude-code-uuid" : base(n);
    await dayEnd(e);
    const r = await e.h.cli("next", "--session", "o2", "--as=orchestrator");
    assertEquals(r.code, 0, r.errs.join("\n"));
    assertEquals((await e.registry.get("o2"))!.env.CLAUDE_SESSION_ID, "claude-code-uuid");
  } finally {
    await e.cleanup();
  }
});

Deno.test("L5: each `next` appends a usage record (unknown with the reason when there is no usage.json)", async () => {
  const d = await daySetup();
  try {
    await dayEnd(d);
    const count = async () => {
      const text = await Deno.readTextFile(`${d.stateDir}/actions.jsonl`);
      return text.trim().split("\n").map((l) => JSON.parse(l)).filter((e) =>
        e.type === "usage" && e.source === "next"
      );
    };
    const before = (await count()).length;
    await nextAs(d, "o2");
    await nextAs(d, "o2");
    const after = await count();
    assertEquals(after.length - before, 2);
    assertEquals(
      after.every((e) => e.known === false && e.reason === "no usage.json"),
      true,
    );
  } finally {
    await d.cleanup();
  }
});

Deno.test("L5: a tick records usage also while the trigger is disabled", async () => {
  const d = await daySetup();
  try {
    await dayEnd(d); // the day end turns the trigger off
    const count = async () =>
      (await Deno.readTextFile(`${d.stateDir}/actions.jsonl`)).trim().split("\n")
        .map((l) => JSON.parse(l)).filter((e) => e.type === "usage" && e.source === "tick").length;
    const before = await count();
    const r = await d.h.cli("tick");
    assertEquals(r.code, 0, r.errs.join("\n"));
    assertEquals(JSON.parse(r.lines[0]).trigger, "disabled");
    assertEquals((await count()) - before, 1);
  } finally {
    await d.cleanup();
  }
});

Deno.test("the day start registers the new orchestrator session in L6 with its CLAUDE_SESSION_ID", async () => {
  const d = await daySetup();
  try {
    const base = d.h.ctx.env;
    d.h.ctx.env = (n) => n === "CLAUDE_SESSION_ID" ? "claude-uuid-1" : base(n);
    await dayEnd(d);
    await nextAs(d, "o2");
    const rec = (await d.registry.get("o2"))!;
    assertEquals([rec.role, rec.state, rec.env.CLAUDE_SESSION_ID], [
      "orchestrator",
      "working",
      "claude-uuid-1",
    ]);
    await nextAs(d, "o2"); // idempotent
    assertEquals((await d.registry.list()).filter((r) => r.id === "o2").length, 1);
  } finally {
    await d.cleanup();
  }
});

Deno.test("a self-registered orchestrator (no adapter handle) is never notified", async () => {
  const d = await daySetup();
  try {
    await dayEnd(d);
    await nextAs(d, "o2"); // begins S1, registers o2 with no handle
    await d.tick();
    assertEquals(d.runtime.notifies.filter((h) => h === "" || h === "h-o2"), []);
  } finally {
    await d.cleanup();
  }
});

Deno.test("RECEIVE return: the begin intent written and day.json lost -> the same token completes with the same record; another token is refused", async () => {
  const d = await daySetup();
  try {
    await d.addWorker("w1", "idle");
    await d.receive("away", "turn-away", 1);
    await d.runStepNext("e1");
    await d.runStepNext("e2");
    await d.workerNext("w1");
    await d.tick();
    assertEquals((await d.day()).phase, "Away");
    await (await import("./gate_flow_support.ts")).addTurn(d.stateDir, "turn-back", "o1", 5, "hb");
    const r = await d.next();
    assert(r.head.startsWith("ACTION RECEIVE turn-back"), r.head);
    await d.log.exec({
      id: r.p.id,
      session: "o1",
      command: "day begin return rec-lost",
      ok: true,
      detail: "from Away",
    });
    const wrong = await d.done(r.p.id, "away");
    assertEquals(wrong.code, 1);
    assert(wrong.errs.join("\n").includes("already began `return`"), wrong.errs.join("\n"));
    assertEquals((await d.day()).phase, "Away");
    const right = await d.done(r.p.id, "return");
    assertEquals(right.code, 0, right.errs.join("\n"));
    assertEquals((await d.day()).record, "rec-lost");
    assertEquals((await d.day()).phase, "S2");
    // the same done again is idempotent
    assertEquals((await d.done(r.p.id, "return")).code, 0);
    assertEquals((await d.execs("day begin return")).length, 1);
  } finally {
    await d.cleanup();
  }
});

Deno.test("RECEIVE return where the machine is not away keeps the legacy effect: a record outside the machine is released", async () => {
  const d = await daySetup();
  try {
    await Deno.writeTextFile(`${d.stateDir}/lifecycle.json`, '{"kind":"away","kinds":["away"]}');
    await d.receive("return", "turn-back", 5);
    assertEquals(await d.lifecycle(), null);
    assertEquals(await d.readJson("day.json"), null); // no machine was started
  } finally {
    await d.cleanup();
  }
});

Deno.test("S4 reader: deferred tasks whose wake time passed and open tasks past their due; closed ones and future dates are not listed", async () => {
  const rows = (status?: string) =>
    JSON.stringify([
      { id: "t-wake", status: "deferred", defer_until: "2026-12-02T09:00:00Z" },
      { id: "t-later", status: "deferred", defer_until: "2026-12-05T09:00:00Z" },
      { id: "t-woken", status: "open", defer_until: "2026-12-01T09:00:00Z" },
      { id: "t-late", status: "open", due_at: "2026-12-01T00:00:00Z" },
      { id: "t-future", status: "open", due_at: "2026-12-09T00:00:00Z" },
      { id: "t-done", status: "closed", due_at: "2026-11-01T00:00:00Z" },
    ].filter((r) => status === undefined || r.status === status));
  const run: BdRunner = (args) => {
    if (args[0] !== "list") return Promise.resolve({ code: 0, stdout: "[]", stderr: "" });
    const i = args.indexOf("--status");
    return Promise.resolve({
      code: 0,
      stdout: rows(i >= 0 ? args[i + 1] : undefined),
      stderr: "",
    });
  };
  const out = await readTimed("/beads", "baton", new Date("2026-12-02T10:00:00Z"), run);
  assertEquals(out, { wakeDue: ["t-wake", "t-woken"], overdue: ["t-late"] });
  const bad: BdRunner = () => Promise.resolve({ code: 1, stdout: "", stderr: "db locked" });
  let threw = false;
  try {
    await readTimed("/beads", "baton", new Date(), bad);
  } catch (e) {
    threw = e instanceof Error && e.message.includes("db locked");
  }
  assert(threw, "an unreadable store throws (S4 reports it and stays)");
});

Deno.test("a return runs S2-S6 only: a later step is refused while it runs", async () => {
  const d = await daySetup();
  try {
    await d.addWorker("w1", "idle");
    await d.receive("away", "turn-away", 1);
    await d.runStepNext("e1");
    await d.runStepNext("e2");
    await d.workerNext("w1");
    await d.tick();
    await d.receive("return", "turn-back", 5);
    const rec = (await d.day()).record!;
    for (const s of ["s7", "s8", "s9", "s10"]) {
      const out = await d.dayCli(s, "--record", rec);
      assertEquals(out.code, 1, s);
      assert(out.errs.join("\n").includes("runs S2-S6 only"), out.errs.join("\n"));
    }
    assertEquals((await d.day()).phase, "S2");
    // a return during the return, or a day_end token, is refused visibly and changes nothing
    await d.receive("away", "turn-again", 6);
    assertEquals((await d.day()).phase, "S2");
  } finally {
    await d.cleanup();
  }
});

Deno.test("tick is read-only for the day start: it never begins S1, whatever the idle orchestrator state", async () => {
  const d = await daySetup();
  try {
    await dayEnd(d);
    await d.registry.upsert({
      id: "o2",
      runtime: "fake",
      handle: "h-o2",
      cwd: "/w",
      env: {},
      model: "opus",
      agent_definition: "orchestrator",
      role: "orchestrator",
      state: "working",
    });
    d.runtime.states.set("h-o2", "idle");
    await d.tick();
    assertEquals((await d.day()).phase, "Off");
    assertEquals((await d.execs("day begin start")).length, 0);
    assertEquals(d.runtime.notifies.filter((h) => h === "h-o2"), []);
  } finally {
    await d.cleanup();
  }
});

Deno.test("projection: the day start operations on the port (s6_done vacuous with no worker, refused with a stopped one; the flag during a rollover)", () => {
  const facts = (
    workers: WorkerFact[],
    phase: "S6" | "Running" | "RollingOver",
    flag?: "Allowed",
  ) => ({
    day: { ...defaultDay(), phase },
    rde: false,
    raw: false,
    trig: true,
    coll: true,
    ho: false,
    items: false,
    flag,
    workers,
  });
  const w = (over: Partial<WorkerFact>): WorkerFact => ({
    id: "w",
    l6: "Active",
    ad: "Idle",
    adapterKnown: true,
    last: "LNone",
    sr: false,
    turn: "AtNext",
    nt: false,
    tries: 0,
    done6: false,
    ...over,
  });
  assertEquals(legalAll(facts([], "S6"), "s6_done").ok, true);
  assertEquals(legalAll(facts([w({ l6: "Stopped", ad: "Absent" })], "S6"), "s6_done").ok, false);
  assertEquals(
    legalAll(facts([w({ l6: "Stopped", ad: "Absent", done6: true, tries: 3 })], "S6"), "s6_done")
      .ok,
    true,
  );
  assertEquals(legalAll(facts([w({ ad: "Absent" })], "S6"), "s6_done").ok, false); // active and absent
  // s6_resume needs a stopped worker S6 has not finished with
  assertEquals(legalWorker(facts([w({})], "S6"), "s6_resume", "w").ok, false);
  const r = legalWorker(facts([w({ l6: "Stopped", ad: "Absent" })], "S6"), "s6_resume", "w", false);
  assert(r.ok && r.state.tries[0] === 1 && r.state.done6[0] === false);
  // the third failure finishes the worker (reported)
  const third = legalWorker(
    facts([w({ l6: "Stopped", ad: "Absent", tries: 2 })], "S6"),
    "s6_resume",
    "w",
    false,
  );
  assert(third.ok && third.state.done6[0] === true);
  // the threshold: prohibited keeps running and sets rpend; allowed rolls over
  const p = legalPhase(facts([], "Running"), "orch_threshold");
  assert(p.ok && p.state.phase === "Running" && p.state.rpend);
  const a = legalPhase(facts([], "Running", "Allowed"), "orch_threshold");
  assert(a.ok && a.state.phase === "RollingOver" && !a.state.rpend);
  assertEquals(legalPhase(facts([], "S6"), "orch_threshold").ok, false);
  assertEquals(legalPhase(facts([], "RollingOver"), "orch_rollover_done").ok, true);
  assertEquals(legalPhase(facts([], "Running"), "orch_rollover_done").ok, false);
});

Deno.test("beginStart: the begin intent written and day.json lost -> the retry reuses the record; a concurrent first next is still one begin", async () => {
  const d = await daySetup();
  try {
    await dayEnd(d);
    const prev = (await d.day()).record;
    await d.log.exec({
      id: null,
      session: "o2",
      command: "day begin start rec-lost",
      ok: true,
      detail: `after ${prev}`,
    });
    const r = await nextAs(d, "o2");
    assert(r.head.startsWith("ACTION RUN day:s1"), r.head);
    assertEquals((await d.day()).record, "rec-lost");
    assertEquals((await d.execs("day begin start")).length, 1);
    // an intent of ANOTHER session or of an older shutdown is not reused
    const e = await daySetup();
    try {
      await dayEnd(e);
      await e.log.exec({
        id: null,
        session: "o7",
        command: "day begin start rec-other",
        ok: true,
        detail: `after ${(await e.day()).record}`,
      });
      await nextAs(e, "o2");
      assert((await e.day()).record !== "rec-other");
    } finally {
      await e.cleanup();
    }
  } finally {
    await d.cleanup();
  }
});

Deno.test("RECEIVE during a return: the turn is received first, then the return step comes back", async () => {
  const d = await daySetup();
  try {
    await d.addWorker("w1", "idle");
    await d.receive("away", "turn-away", 1);
    await d.runStepNext("e1");
    await d.runStepNext("e2");
    await d.workerNext("w1");
    await d.tick();
    await d.receive("return", "turn-back", 5);
    await (await import("./gate_flow_support.ts")).addTurn(d.stateDir, "turn-mid", "o1", 9, "hm");
    const rcv = await d.next();
    assert(rcv.head.startsWith("ACTION RECEIVE turn-mid"), rcv.head);
    assertEquals((await d.done(rcv.p.id, "comment:t1")).code, 0);
    const back = await d.next();
    assert(back.head.startsWith("ACTION RUN day:s2"), back.head);
    assertEquals((await d.day()).phase, "S2");
  } finally {
    await d.cleanup();
  }
});
