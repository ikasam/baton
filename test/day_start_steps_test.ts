// The day start and return steps one by one (child 7, PR B): premises, the crash and retry windows
// (intent written / effect lost, effect done / advance lost, two concurrent runs, a conflicting
// retry), the REPORT-and-stay rule, and the closed consumer table of S8. No bd.

import { assert, assertEquals } from "./deps.ts";
import { daySetup } from "./day_support.ts";
import type { D } from "./day_support.ts";
import { dayEnd } from "./day_start_support.ts";
import { type DayDeps, runStep, type StepOutcome } from "../src/day/steps.ts";
import { beginStart, itemToken, s8Hint } from "../src/day/start.ts";
import { type DayState, dayView, type StartStepName } from "../src/day/state.ts";
import { CONSUMERS, type HandoffFile, type HandoffItem, writeHandoff } from "../src/day/handoff.ts";
import { replaceMachineRecord } from "../src/request/lifecycle_write.ts";

const who = { session: "o2" };
const sdeps = (d: D, over: Partial<DayDeps> = {}) =>
  d.deps({
    audit: () => Promise.resolve({ caught_up: true }),
    listTimed: () => Promise.resolve({ wakeDue: [], overdue: [] }),
    ...over,
  });
const step = (
  d: D,
  s: StartStepName,
  over: Partial<DayDeps> = {},
  opts: { record?: string; worker?: string; item?: string } = {},
) => runStep(sdeps(d, over), s, who, opts);
const ok = (o: StepOutcome, why: string) => assert(o.ok, `${why}: ${o.error ?? o.lines.join()}`);

/** A finished day end, then the day start begun by `o2`; returns the start record. */
async function begin(d: D): Promise<string> {
  await dayEnd(d);
  const b = await beginStart(sdeps(d), who);
  assertEquals(b.kind, "started");
  return (await d.day()).record!;
}

/** Runs the steps in order until the machine is at `until` (inclusive of nothing past it). */
async function upTo(d: D, until: StartStepName, over: Partial<DayDeps> = {}) {
  const order: StartStepName[] = ["s1", "s2", "s3", "s4", "s5", "s6", "s7", "s8", "s9", "s10"];
  for (const s of order) {
    if (s === until) return;
    for (let i = 0; i < 10 && (await d.day()).phase === s.toUpperCase(); i++) {
      ok(await step(d, s, over), s);
    }
  }
}

const rewind = async (d: D, phase: string, patch: Record<string, unknown> = {}) => {
  const day = await d.day();
  await Deno.writeTextFile(
    `${d.stateDir}/day.json`,
    JSON.stringify({ ...day, phase, failed: null, ...patch }),
  );
};

const handoff = (items: Partial<HandoffItem>[]): HandoffFile => ({
  version: 1,
  record: "older",
  written_at: "2026-12-01T00:00:00Z",
  items: items.map((i, n) => ({
    id: `open_ask:a${n}`,
    kind: "open_ask",
    ref: `a${n}`,
    next_action: CONSUMERS.open_ask,
    consumed: false,
    ...i,
  } as HandoffItem)),
});

// ---- S1 ------------------------------------------------------------------------------------

Deno.test("S1: a missing handoff goes on with ONE REPORT; a valid one does not report", async () => {
  const d = await daySetup();
  try {
    const rec = await begin(d);
    await Deno.remove(`${d.stateDir}/handoff.json`); // E6 wrote an empty one: now there is none
    ok(await step(d, "s1"), "s1");
    assertEquals((await d.day()).phase, "S2");
    assertEquals((await d.execs("REPORT day_start_handoff_missing")).length, 1);
    // the same step again is already committed; no second REPORT
    const again = await step(d, "s1");
    assert(again.ok && again.already, "already committed");
    assertEquals((await d.execs("REPORT day_start_handoff_missing")).length, 1);
    assertEquals((await d.execs(`day s1 ${rec} intent`)).length, 1);
  } finally {
    await d.cleanup();
  }
});

Deno.test("S1: a corrupt or unreadable handoff is NOT missing: REPORT, stay; a fixed file passes", async () => {
  const d = await daySetup();
  try {
    await begin(d);
    for (
      const bad of [
        "{ not json",
        JSON.stringify({ version: 2, items: [] }),
        JSON.stringify({ version: 1, record: "r", written_at: "t", items: [{ id: "x" }] }),
        JSON.stringify({ version: 1, record: "r", written_at: "t", items: "no" }),
      ]
    ) {
      await Deno.writeTextFile(`${d.stateDir}/handoff.json`, bad);
      const out = await step(d, "s1");
      assert(!out.ok && out.error!.includes("stays at S1"), out.error);
      assertEquals((await d.day()).phase, "S1");
      assertEquals((await d.execs("REPORT day_start_handoff_missing")).length, 0);
    }
    assertEquals((await d.execs("REPORT day_step_failed s1")).length, 1); // once per step and record
    // the orchestrator waits (no loop of RUNs); the tick retries
    const v = dayView(await d.day());
    assertEquals(v.kind, "wait");
    await writeHandoff(d.stateDir, handoff([{ consumed: true }]));
    ok(await step(d, "s1"), "fixed");
    assertEquals((await d.day()).phase, "S2");
    assertEquals((await d.execs("REPORT day_start_handoff_missing")).length, 0);
  } finally {
    await d.cleanup();
  }
});

Deno.test("S1: an unknown kind in the file is not a shape error (S8 refuses it by name)", async () => {
  const d = await daySetup();
  try {
    await begin(d);
    await writeHandoff(d.stateDir, handoff([{ id: "x:1", kind: "from_another_version" as never }]));
    ok(await step(d, "s1"), "s1");
    assertEquals((await d.day()).phase, "S2");
  } finally {
    await d.cleanup();
  }
});

// ---- the shared windows of the simple steps -----------------------------------------------------

const SIMPLE: [StartStepName, string][] = [
  ["s1", "S1"],
  ["s2", "S2"],
  ["s3", "S3"],
  ["s4", "S4"],
  ["s5", "S5"],
  ["s7", "S7"],
  ["s9", "S9"],
  ["s10", "S10"],
];

Deno.test("every simple step: intent written / effect lost, effect done / advance lost, two concurrent runs, a conflicting retry", async () => {
  for (const [s, phase] of SIMPLE) {
    // (a) the intent was written, the effect lost: one intent after the retry, the step advances
    const a = await daySetup();
    try {
      const rec = await begin(a);
      await upTo(a, s);
      const params =
        { s1: "read", s2: "release", s3: "audit", s4: "list", s5: "usage", s7: "successor" }[
          s as string
        ] ?? { s9: "switches", s10: "report" }[s as string]!;
      await a.log.exec({
        id: null,
        session: "o2",
        command: `day ${s} ${rec} intent`,
        ok: true,
        detail: params,
      });
      ok(await step(a, s), `${s} retry after the intent`);
      assertEquals((await a.execs(`day ${s} ${rec} intent`)).length, 1, s);
      assert((await a.day()).phase !== phase, `${s} advanced`);
      // (b) the effect done, the advance lost: the retry only advances, nothing is written twice
      const intents = (await a.execs("day ")).filter((e) => e.type === "exec").length;
      await rewind(a, phase);
      ok(await step(a, s), `${s} retry after the effect`);
      assert((await a.day()).phase !== phase, `${s} advanced again`);
      assertEquals((await a.execs(`day ${s} ${rec} intent`)).length, 1, s);
      assert((await a.execs("day ")).length >= intents, s);
    } finally {
      await a.cleanup();
    }
    // (c) two concurrent runs: one effect
    const b = await daySetup();
    try {
      const rec = await begin(b);
      await upTo(b, s);
      const [x, y] = await Promise.all([step(b, s), step(b, s)]);
      assert(x.ok && y.ok, `${s}: ${x.error} ${y.error}`);
      assertEquals((await b.execs(`day ${s} ${rec} intent`)).length, 1, s);
      assertEquals((await b.execs(`day ${s} ${rec} done`)).length, 1, s);
    } finally {
      await b.cleanup();
    }
    // (d) a retry whose intent differs from the committed one is refused naming it
    const c = await daySetup();
    try {
      const rec = await begin(c);
      await upTo(c, s);
      await c.log.exec({
        id: null,
        session: "o2",
        command: `day ${s} ${rec} intent`,
        ok: true,
        detail: "something else",
      });
      const out = await step(c, s);
      assert(!out.ok && out.error!.includes("already committed with `something else`"), out.error);
      assertEquals((await c.day()).phase, phase);
    } finally {
      await c.cleanup();
    }
  }
});

Deno.test("a step of another record, a step ahead of the machine, or no machine is refused; a passed step is already committed", async () => {
  const d = await daySetup();
  try {
    const rec = await begin(d);
    const wrong = await step(d, "s1", {}, { record: "not-the-record" });
    assert(!wrong.ok && wrong.error!.includes(rec), wrong.error);
    const ahead = await step(d, "s3");
    assert(!ahead.ok && ahead.error!.includes("not S3"), ahead.error);
    ok(await step(d, "s1"), "s1");
    const past = await step(d, "s1");
    assert(past.ok && past.already);
    // a return runs S2-S6 only
    const e = await daySetup();
    try {
      const none = await step(e, "s1");
      assert(!none.ok, "no machine");
    } finally {
      await e.cleanup();
    }
  } finally {
    await d.cleanup();
  }
});

// ---- S2 ------------------------------------------------------------------------------------

Deno.test("S2: releases day_end, or away, whether the shutdown completed or not; quota is kept; per-worker counters reset", async () => {
  for (const kind of ["day_end", "away"] as const) {
    const d = await daySetup();
    try {
      await d.addWorker("w1", "absent", "stopped");
      await dayEnd(d);
      await Deno.writeTextFile(
        `${d.stateDir}/lifecycle.json`,
        JSON.stringify({ kind: "quota", kinds: ["quota"] }),
      );
      await replaceMachineRecord(d.stateDir, kind, "old-record"); // left over, maybe incomplete
      assertEquals((await d.lifecycle()).kinds.includes(kind), true);
      await beginStart(sdeps(d), who);
      ok(await step(d, "s1"), "s1");
      // pretend S6 counters of an earlier day are in the file
      const day = await d.day();
      await Deno.writeTextFile(
        `${d.stateDir}/day.json`,
        JSON.stringify({ ...day, workers: { w1: { nt: true, tries: 2, done6: true } } }),
      );
      ok(await step(d, "s2"), "s2");
      assertEquals((await d.lifecycle()).kinds, ["quota"]);
      assertEquals((await d.day()).workers.w1, { nt: false, tries: 0, done6: false });
      assertEquals((await d.execs("day s2 "))[1].type === "exec" && (await d.execs("day s2 "))[1], {
        ...(await d.execs("day s2 "))[1],
      });
    } finally {
      await d.cleanup();
    }
  }
});

// ---- S3 ------------------------------------------------------------------------------------

Deno.test("S3: the audit runs once across the windows; a failing audit REPORTs and the machine stays", async () => {
  const d = await daySetup();
  try {
    const rec = await begin(d);
    await upTo(d, "s3");
    let calls = 0;
    const audit = () => {
      calls++;
      return Promise.resolve({ newHumanTurns: 3 });
    };
    ok(await step(d, "s3", { audit }), "s3");
    assertEquals(calls, 1);
    assertEquals((await d.execs(`day s3 ${rec} audited`))[0].type === "exec", true);
    await rewind(d, "S3"); // the advance was lost
    ok(await step(d, "s3", { audit }), "retry");
    assertEquals(calls, 1); // the recorded result is reused: never audited twice
    // a failing audit
    const e = await daySetup();
    try {
      await begin(e);
      await upTo(e, "s3");
      const out = await step(e, "s3", {
        audit: () => Promise.reject(new Error("transcript gone")),
      });
      assert(!out.ok && out.error!.includes("stays at S3"), out.error);
      assertEquals((await e.day()).phase, "S3");
      assertEquals((await e.execs("REPORT day_step_failed s3")).length, 1);
      const none = await step(e, "s3", { audit: undefined });
      assert(!none.ok, "no audit runner");
    } finally {
      await e.cleanup();
    }
  } finally {
    await d.cleanup();
  }
});

// ---- S4 ------------------------------------------------------------------------------------

Deno.test("S4: the wake-due and overdue ids are one L1 exec; an unreadable store REPORTs and stays; the recorded listing is reused", async () => {
  const d = await daySetup();
  try {
    const rec = await begin(d);
    await upTo(d, "s4");
    let calls = 0;
    const listTimed = () => {
      calls++;
      return Promise.resolve({ wakeDue: ["t-b", "t-a"], overdue: ["t-z"] });
    };
    ok(await step(d, "s4", { listTimed }), "s4");
    const ev = await d.execs(`day s4 ${rec} listed`);
    assertEquals(ev.length, 1);
    assertEquals(
      ev[0].type === "exec" && JSON.parse(ev[0].detail!),
      { wake_due: ["t-a", "t-b"], overdue: ["t-z"] },
    );
    await rewind(d, "S4");
    ok(await step(d, "s4", { listTimed }), "retry");
    assertEquals(calls, 1);
    const e = await daySetup();
    try {
      await begin(e);
      await upTo(e, "s4");
      const out = await step(e, "s4", { listTimed: () => Promise.reject(new Error("bd down")) });
      assert(!out.ok && out.error!.includes("stays at S4"), out.error);
      assertEquals((await e.day()).phase, "S4");
      assertEquals((await e.execs("REPORT day_step_failed s4")).length, 1);
      const nostore = await step(e, "s4", { listTimed: undefined });
      assert(!nostore.ok && nostore.error!.includes("stays at S4"));
    } finally {
      await e.cleanup();
    }
  } finally {
    await d.cleanup();
  }
});

// ---- S5 ------------------------------------------------------------------------------------

Deno.test("S5: unknown stays unknown; over the limit records `throttling in force`; one L5 sample per record", async () => {
  for (
    const [name, usage, want] of [
      ["unknown", { known: false as const, reason: "no usage.json" }, "unknown: no usage.json"],
      [
        "over",
        {
          known: true as const,
          weekShare: 0.95,
          fiveHourShare: 0.1,
          observedAt: "2026-12-02T10:00:00Z",
        },
        "in force: week_share 0.95 >= 0.9",
      ],
      [
        "under",
        {
          known: true as const,
          weekShare: 0.2,
          fiveHourShare: 0.1,
          observedAt: "2026-12-02T10:00:00Z",
        },
        "not in force",
      ],
    ] as const
  ) {
    const d = await daySetup();
    try {
      const rec = await begin(d);
      await upTo(d, "s5");
      ok(await step(d, "s5", { readUsage: () => Promise.resolve(usage) }), name);
      const t = await d.execs(`day s5 ${rec} throttle`);
      assertEquals(t.length, 1);
      assertEquals(t[0].type === "exec" && t[0].detail, want, name);
      await rewind(d, "S5");
      ok(await step(d, "s5", { readUsage: () => Promise.resolve(usage) }), `${name} retry`);
      const lines = (await Deno.readTextFile(`${d.stateDir}/usage-samples.jsonl`)).trim().split(
        "\n",
      );
      assertEquals(lines.filter((l) => l.includes(`"record":"${rec}"`)).length, 1, name);
      assertEquals((await d.execs(`day s5 ${rec} throttle`)).length, 1);
    } finally {
      await d.cleanup();
    }
  }
});

// ---- S6 ------------------------------------------------------------------------------------

async function s6Setup(workers: [string, "absent" | "idle" | "working", "stopped" | "working"][]) {
  const d = await daySetup();
  await dayEnd(d); // (the workers come after the day end: their state is what S6 finds)
  for (const [id, st, l6] of workers) await d.addWorker(id, st, l6);
  assertEquals((await beginStart(sdeps(d), who)).kind, "started");
  await upTo(d, "s6");
  return d;
}

Deno.test("S6: one worker per action; a finished S6 moves on; only a stopped worker is resumed", async () => {
  const d = await s6Setup([["w1", "absent", "stopped"], ["w2", "absent", "stopped"], [
    "w3",
    "working",
    "working",
  ]]);
  try {
    ok(await step(d, "s6"), "first");
    assertEquals(d.runtime.resumes, ["w1"]);
    assertEquals((await d.day()).phase, "S6");
    ok(await step(d, "s6", {}, { worker: "w2" }), "named");
    assertEquals(d.runtime.resumes, ["w1", "w2"]);
    const nothing = await step(d, "s6", {}, { worker: "w3" }); // working: nothing to do
    assert(nothing.ok && nothing.lines[0].includes("nothing to do"));
    assertEquals(d.runtime.resumes, ["w1", "w2"]);
    ok(await step(d, "s6"), "finish");
    assertEquals((await d.day()).phase, "S7");
    assertEquals(d.runtime.resumes, ["w1", "w2"]);
  } finally {
    await d.cleanup();
  }
});

Deno.test("S6: three failed resumes REPORT and go on to the next worker; L6 stays stopped", async () => {
  const d = await s6Setup([["w1", "absent", "stopped"], ["w2", "absent", "stopped"]]);
  try {
    d.runtime.resumeFails.add("h-w1");
    for (let n = 1; n <= 3; n++) {
      ok(await step(d, "s6"), `attempt ${n}`);
      assertEquals((await d.day()).workers.w1.tries, n);
    }
    assertEquals(d.runtime.resumes, ["w1", "w1", "w1"]);
    assertEquals((await d.day()).workers.w1.done6, true);
    assertEquals((await d.execs("REPORT s6_resume_failed")).length, 1);
    assertEquals(await d.sessionState("w1"), "stopped");
    ok(await step(d, "s6"), "next worker");
    assertEquals(d.runtime.resumes.at(-1), "w2");
    ok(await step(d, "s6"), "finish");
    assertEquals((await d.day()).phase, "S7");
  } finally {
    await d.cleanup();
  }
});

Deno.test("S6: a resumed session that is absent again counts as a failed attempt; three of them REPORT", async () => {
  const d = await s6Setup([["w1", "absent", "stopped"]]);
  try {
    ok(await step(d, "s6"), "the first resume");
    assertEquals(d.runtime.resumes.length, 1);
    // each time it is absent again at the next check: a failed attempt (the port counts it); a
    // run marks it stopped and, below three failures, resumes it again in the same action
    for (let n = 1; n <= 3; n++) {
      d.runtime.states.set("h-w1", "absent"); // it died again
      ok(await step(d, "s6"), `absent again ${n}`);
      assertEquals((await d.day()).workers.w1.tries, n);
      assertEquals(d.runtime.resumes.length, Math.min(n + 1, 3));
    }
    assertEquals(d.runtime.resumes.length, 3);
    assertEquals((await d.day()).workers.w1, { nt: false, tries: 3, done6: true });
    assertEquals((await d.execs("REPORT s6_resume_failed")).length, 1);
    assertEquals(await d.sessionState("w1"), "stopped");
    ok(await step(d, "s6"), "finish");
    assertEquals((await d.day()).phase, "S7");
  } finally {
    await d.cleanup();
  }
});

Deno.test("S6: an unconfirmed worker (L6 not stopped) is never resumed; absent in the adapter it is marked stopped, then resumed", async () => {
  const d = await s6Setup([["w1", "working", "working"], ["w2", "idle", "waiting" as never]]);
  try {
    ok(await step(d, "s6"), "finish at once");
    assertEquals(d.runtime.resumes, []);
    assertEquals((await d.day()).phase, "S7");
  } finally {
    await d.cleanup();
  }
  const e = await s6Setup([["w3", "absent", "working"]]); // L6 says working, the adapter says absent
  try {
    ok(await step(e, "s6"), "reconcile + resume");
    assertEquals(e.runtime.resumes, ["w3"]);
    assertEquals((await e.execs("day s6.mark.0.0 ")).length >= 1, true);
    assertEquals((await e.day()).workers.w3.done6, true);
    ok(await step(e, "s6"), "finish");
  } finally {
    await e.cleanup();
  }
});

Deno.test("S6: L6 stopped but the adapter reads it running is not resumed again; a dialog or unreadable state fails closed", async () => {
  const d = await s6Setup([["w1", "absent", "stopped"]]);
  try {
    d.runtime.states.set("h-w1", "idle"); // someone restarted it by hand
    ok(await step(d, "s6"), "found running");
    assertEquals(d.runtime.resumes, []);
    assertEquals(await d.sessionState("w1"), "working");
    assertEquals((await d.day()).workers.w1.done6, true);
  } finally {
    await d.cleanup();
  }
  const e = await s6Setup([["w1", "absent", "stopped"]]);
  try {
    e.runtime.states.set("h-w1", "dialog");
    const out = await step(e, "s6");
    assert(!out.ok && out.error!.includes("stays at S6"), out.error);
    assertEquals(e.runtime.resumes, []);
    assertEquals((await e.day()).phase, "S6");
  } finally {
    await e.cleanup();
  }
  // an active session whose adapter state cannot be read blocks the end of S6
  const f = await s6Setup([["w1", "working", "working"]]);
  try {
    f.runtime.state = () => Promise.reject(new Error("herdr unreachable"));
    const out = await step(f, "s6");
    assert(!out.ok && out.error!.includes("could not be read"), out.error);
    assertEquals((await f.day()).phase, "S6");
  } finally {
    await f.cleanup();
  }
});

Deno.test("S6: the windows of an attempt: intent lost, resume done and record lost, failure recorded and count lost", async () => {
  // (a) intent written, the resume never called: the retry resumes once
  const a = await s6Setup([["w1", "absent", "stopped"]]);
  try {
    const rec = (await a.day()).record!;
    await a.log.exec({
      id: null,
      session: "o2",
      command: `day s6.a1 ${rec} w1 intent`,
      ok: true,
      detail: "resume",
    });
    ok(await step(a, "s6"), "retry");
    assertEquals(a.runtime.resumes, ["w1"]);
    assertEquals((await a.execs(`day s6.a1 ${rec} w1 intent`)).length, 1);
  } finally {
    await a.cleanup();
  }
  // (b) the adapter resumed it, the record was lost: found running, never resumed twice
  const b = await s6Setup([["w1", "absent", "stopped"]]);
  try {
    const rec = (await b.day()).record!;
    await b.log.exec({
      id: null,
      session: "o2",
      command: `day s6.a1 ${rec} w1 intent`,
      ok: true,
      detail: "resume",
    });
    b.runtime.states.set("h-w1", "idle");
    ok(await step(b, "s6"), "retry");
    assertEquals(b.runtime.resumes, []);
    assertEquals((await b.day()).workers.w1.done6, true);
  } finally {
    await b.cleanup();
  }
  // (c) a failure was recorded, the count was lost: the retry only completes the count
  const c = await s6Setup([["w1", "absent", "stopped"]]);
  try {
    const rec = (await c.day()).record!;
    for (const [cmd, detail] of [[`intent`, "resume"], [`failed`, "adapter down"]]) {
      await c.log.exec({
        id: null,
        session: "o2",
        command: `day s6.a1 ${rec} w1 ${cmd}`,
        ok: cmd !== "failed",
        detail,
      });
    }
    ok(await step(c, "s6"), "retry");
    assertEquals(c.runtime.resumes, []); // not called a second time for the same attempt
    assertEquals((await c.day()).workers.w1.tries, 1);
  } finally {
    await c.cleanup();
  }
  // (d) a conflicting retry of an attempt is refused naming the committed intent
  const e = await s6Setup([["w1", "absent", "stopped"]]);
  try {
    const rec = (await e.day()).record!;
    await e.log.exec({
      id: null,
      session: "o2",
      command: `day s6.a1 ${rec} w1 intent`,
      ok: true,
      detail: "other",
    });
    const out = await step(e, "s6");
    assert(!out.ok && out.error!.includes("already committed with `other`"), out.error);
    assertEquals(e.runtime.resumes, []);
  } finally {
    await e.cleanup();
  }
});

Deno.test("S6: a planned or starting session is not part of S6", async () => {
  const d = await daySetup();
  try {
    await dayEnd(d);
    await d.addWorker("w1", "absent", "working");
    const rec = await d.registry.get("w1");
    await d.registry.upsert({ ...rec!, state: "planned" });
    await beginStart(sdeps(d), who);
    await upTo(d, "s6");
    ok(await step(d, "s6"), "s6");
    assertEquals(d.runtime.resumes, []);
    assertEquals((await d.day()).phase, "S7");
  } finally {
    await d.cleanup();
  }
});

// ---- S7 ------------------------------------------------------------------------------------

Deno.test("S7: a pending rollover retires the PREDECESSOR orchestrator record; nothing pending is a skip", async () => {
  for (const rpend of [true, false]) {
    const d = await daySetup();
    try {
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
      await dayEnd(d);
      await Deno.writeTextFile(
        `${d.stateDir}/day.json`,
        JSON.stringify({ ...(await d.day()), rpend }),
      );
      await beginStart(sdeps(d), who);
      await upTo(d, "s7");
      const rec = (await d.day()).record!;
      ok(await step(d, "s7"), "s7");
      assertEquals(await d.sessionState("o1"), rpend ? "retired" : "working");
      assertEquals(await d.sessionState("o2"), "working"); // the successor is the current session
      assertEquals((await d.day()).rpend, false);
      assertEquals((await d.execs(`day s7.retire ${rec} o1`)).length > 0, rpend);
      // the retry writes nothing twice
      await rewind(d, "S7", { rpend });
      ok(await step(d, "s7"), "retry");
      assertEquals((await d.execs(`day s7.retire ${rec} o1 retired`)).length, rpend ? 1 : 0);
    } finally {
      await d.cleanup();
    }
  }
});

// ---- S8 ------------------------------------------------------------------------------------

async function s8Setup(items: Partial<HandoffItem>[], over: Partial<DayDeps> = {}) {
  const d = await daySetup();
  await begin(d);
  await writeHandoff(d.stateDir, handoff(items));
  await upTo(d, "s8", over);
  return d;
}

Deno.test("S8: one action per item, in order; S9 is unreachable until every item is consumed; nothing is dropped", async () => {
  const d = await s8Setup([{}, {}, {}]);
  try {
    assertEquals((await s8Hint(d.stateDir)).item, "open_ask:a0");
    for (let n = 0; n < 3; n++) {
      ok(await step(d, "s8"), `item ${n}`);
      assertEquals((await d.day()).phase, "S8");
      assertEquals((await d.day()).handoff.consumed, n + 1);
    }
    const early = await step(d, "s9");
    assert(early.ok === false || early.already === undefined);
    assertEquals((await d.day()).phase, "S8"); // consumed items alone do not advance it
    ok(await step(d, "s8"), "the step that ends S8");
    assertEquals((await d.day()).phase, "S9");
    const h = await d.readJson("handoff.json") as HandoffFile;
    assertEquals(h.items.every((i) => i.consumed && i.outcome === "resolved"), true);
  } finally {
    await d.cleanup();
  }
  // S9 refused while an item is left
  const e = await s8Setup([{}, {}]);
  try {
    ok(await step(e, "s8"), "first");
    const refused = await step(e, "s9");
    assert(!refused.ok && refused.error!.includes("not S9"), refused.error);
  } finally {
    await e.cleanup();
  }
});

Deno.test("S8: an item of a kind with no consumer fails closed: REPORT, stay, never consumed, S9 unreachable", async () => {
  const d = await s8Setup([
    { id: "open_ask:a0", ref: "a0" },
    { id: "from_another_version:x", kind: "from_another_version" as never, ref: "x" },
  ]);
  try {
    ok(await step(d, "s8"), "the known one");
    const out = await step(d, "s8");
    assert(!out.ok && out.error!.includes("no consuming action exists"), out.error);
    assertEquals((await d.day()).phase, "S8");
    assertEquals((await d.execs("REPORT day_step_failed s8")).length, 1);
    const h = await d.readJson("handoff.json") as HandoffFile;
    assertEquals(h.items.map((i) => i.consumed), [true, false]);
    assertEquals(dayView(await d.day(), await s8Hint(d.stateDir)).kind, "wait");
    // naming it explicitly changes nothing
    const named = await step(d, "s8", {}, { item: "from_another_version:x" });
    assert(!named.ok);
    const s9 = await step(d, "s9");
    assert(!s9.ok);
    assertEquals((await d.day()).phase, "S8");
  } finally {
    await d.cleanup();
  }
});

Deno.test("S8: an item that is still open is taken over (left to the ordinary flow); one that is gone is resolved", async () => {
  const d = await s8Setup([{ ref: "a0", id: "open_ask:a0" }, { ref: "a1", id: "open_ask:a1" }]);
  try {
    await d.log.issue({
      id: "a0",
      role: "orchestrator",
      session: "o9",
      kind: "ASK",
      detail: "turn-q",
      commands: [],
      accepts: ["filled"],
      input: {},
    });
    ok(await step(d, "s8"), "a0");
    ok(await step(d, "s8"), "a1");
    const h = await d.readJson("handoff.json") as HandoffFile;
    assertEquals(h.items.map((i) => i.outcome), ["open", "resolved"]);
    // the open ASK of the predecessor o9 was handed to the day-start session o2: o9's work is
    // adopted (an L1 event) and the ASK is closed `superseded`, issued again by the ordinary flow
    assertEquals((await d.log.actions()).get("a0")?.result, "superseded");
    const adopt = (await d.log.events()).filter((e) => e.type === "session_adopt");
    // (S8 adopts EVERY earlier orchestrator session before the first item: the day-end session o1
    // too, then the item's owner o9 is found already adopted; one event each)
    assertEquals(adopt.map((e) => e.type === "session_adopt" && [e.from, e.to]), [
      ["o1", "o2"],
      ["o9", "o2"],
    ]);
  } finally {
    await d.cleanup();
  }
});

Deno.test("S8: the windows: verdict recorded and the file write lost keeps the verdict; --item must exist; a conflicting intent is refused", async () => {
  const d = await s8Setup([{ ref: "a0", id: "open_ask:a0" }]);
  try {
    const rec = (await d.day()).record!;
    // the verdict `open` was committed, but the item is not marked: the retry honours it even
    // though the subject reads resolved now
    await d.log.exec({
      id: null,
      session: "o2",
      command: `day s8 ${rec} open_ask:a0 intent`,
      ok: true,
      detail: "kind=open_ask",
    });
    await d.log.exec({
      id: null,
      session: "o2",
      command: `day s8 ${rec} open_ask:a0 verdict`,
      ok: true,
      detail: "open",
    });
    ok(await step(d, "s8"), "retry");
    const h = await d.readJson("handoff.json") as HandoffFile;
    assertEquals(h.items[0].outcome, "open");
    assertEquals((await d.execs(`day s8 ${rec} open_ask:a0 verdict`)).length, 1);
    const none = await step(d, "s8", {}, { item: "no-such-item" });
    assert(!none.ok && none.error!.includes("no item"), none.error);
    const again = await step(d, "s8", {}, { item: "open_ask:a0" });
    assert(again.ok && again.lines[0].includes("already consumed"));
  } finally {
    await d.cleanup();
  }
  const e = await s8Setup([{ ref: "a0", id: "open_ask:a0" }]);
  try {
    const rec = (await e.day()).record!;
    await e.log.exec({
      id: null,
      session: "o2",
      command: `day s8 ${rec} open_ask:a0 intent`,
      ok: true,
      detail: "kind=open_gate",
    });
    const out = await step(e, "s8");
    assert(!out.ok && out.error!.includes("already committed with `kind=open_gate`"), out.error);
  } finally {
    await e.cleanup();
  }
});

Deno.test("S8: a store that cannot be read keeps the item unconsumed and the machine at S8", async () => {
  const d = await s8Setup([{
    id: "held_task:t1",
    kind: "held_task",
    ref: "t1",
    next_action: CONSUMERS.held_task,
  }]);
  try {
    const out = await step(d, "s8", {
      taskInfo: () => Promise.reject(new Error("bd down")),
    });
    assert(!out.ok && out.error!.includes("stays at S8"), out.error);
    assertEquals(((await d.readJson("handoff.json")) as HandoffFile).items[0].consumed, false);
    const none = await step(d, "s8", { taskInfo: undefined });
    assert(!none.ok);
    ok(
      await step(d, "s8", {
        taskInfo: () => Promise.resolve({ status: "closed", holder: "none", assignee: "" }),
      }),
      "readable",
    );
    assertEquals(((await d.readJson("handoff.json")) as HandoffFile).items[0].outcome, "resolved");
  } finally {
    await d.cleanup();
  }
});

Deno.test("S8: an item id that is not safe in a command line is addressed as idx-<n>", async () => {
  const items =
    handoff([{ id: "open_ask:a b", ref: "a b" }, { id: "open_ask:ok", ref: "ok" }]).items;
  assertEquals(itemToken(items, items[0]), "idx-0");
  assertEquals(itemToken(items, items[1]), "open_ask:ok");
  const d = await s8Setup([{ id: "open_ask:a b", ref: "a b" }]);
  try {
    assertEquals((await s8Hint(d.stateDir)).item, "idx-0");
    ok(await step(d, "s8", {}, { item: "idx-0" }), "by index");
    assertEquals(((await d.readJson("handoff.json")) as HandoffFile).items[0].consumed, true);
  } finally {
    await d.cleanup();
  }
});

// ---- S9 / S10 ---------------------------------------------------------------------------------

Deno.test("S9: `not configured` is recorded explicitly; a configured hook runs once; a failing hook REPORTs and the machine stays", async () => {
  const d = await daySetup();
  try {
    const rec = await begin(d);
    await upTo(d, "s9");
    await Deno.writeTextFile(
      `${d.stateDir}/hooks.json`,
      JSON.stringify({
        trigger_enable: ["enable-trigger", "x"],
        collector_start: ["start-collector"],
      }),
    );
    const ran: string[][] = [];
    let fail = true;
    const runHook = (argv: string[]) => {
      ran.push(argv);
      return Promise.resolve({ code: argv[0] === "start-collector" && fail ? 1 : 0 });
    };
    const out = await step(d, "s9", { runHook });
    assert(!out.ok && out.error!.includes("stays at S9"), out.error);
    assertEquals((await d.day()).phase, "S9");
    assertEquals((await d.readJson("trigger.json")).enabled, true); // the trigger hook passed
    assertEquals((await d.readJson("trigger.json")).hook, "ran");
    assertEquals(await d.readJson("collector.json").then((c) => c?.enabled), false); // still off
    assertEquals((await d.execs("REPORT day_step_failed s9")).length, 1);
    fail = false;
    ok(await step(d, "s9", { runHook }), "retry");
    assertEquals((await d.day()).phase, "S10");
    assertEquals(ran.filter((a) => a[0] === "enable-trigger").length, 1); // not run twice
    assertEquals((await d.execs(`day s9 ${rec} trigger enabled`)).length, 1);
    assertEquals((await d.readJson("collector.json")).hook, "ran");
  } finally {
    await d.cleanup();
  }
  // no hooks.json: recorded as not_configured, never a silent ok; a hooks file that does not parse
  const e = await daySetup();
  try {
    await begin(e);
    await upTo(e, "s9");
    await Deno.writeTextFile(`${e.stateDir}/hooks.json`, "{ nope");
    const bad = await step(e, "s9");
    assert(!bad.ok, "an unusable hooks file fails the step");
    await Deno.remove(`${e.stateDir}/hooks.json`);
    ok(await step(e, "s9"), "no hooks");
    assertEquals((await e.readJson("trigger.json")).hook, "not_configured");
    assertEquals((await e.readJson("collector.json")).hook, "not_configured");
  } finally {
    await e.cleanup();
  }
});

Deno.test("S9 and S10 under tick: a failing hook is retried by tick while the trigger is off, the orchestrator is woken; S10 REPORTs once", async () => {
  const d = await daySetup();
  try {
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
    await begin(d);
    await upTo(d, "s9");
    await Deno.writeTextFile(
      `${d.stateDir}/hooks.json`,
      JSON.stringify({ trigger_enable: ["enable-trigger"] }),
    );
    let code = 1;
    d.h.ctx.runHook = () => Promise.resolve({ code });
    d.runtime.states.set("h-o2", "idle");
    // the first run fails: the machine stays at S9 and the trigger is still off
    const first = await d.h.cli("day", "s9", "--claude-dir", `${d.stateDir}/claude`);
    assertEquals(first.code, 1);
    assertEquals((await d.day()).phase, "S9");
    assertEquals((await d.readJson("trigger.json")).enabled, false); // E7 turned it off
    // the tick retries it while the trigger is off, and the hook passes now
    code = 0;
    await d.tick();
    assertEquals((await d.day()).phase, "S10");
    assertEquals((await d.readJson("trigger.json")).enabled, true);
    assert(d.runtime.notifies.includes("h-o2"), "the orchestrator is woken for S10");
    // S10 once, however many runs
    const rec = (await d.day()).record!;
    const [x, y] = await Promise.all([step(d, "s10"), step(d, "s10")]);
    assert(x.ok && y.ok);
    assertEquals((await d.execs("REPORT day_start ")).length, 1);
    assertEquals((await d.day()).phase, "Running");
    const late = await step(d, "s10", {}, { record: rec });
    assert(late.ok && late.already);
  } finally {
    await d.cleanup();
  }
});

Deno.test("the day start can be read as a view: the printed line names the step and the record", async () => {
  const d = await daySetup();
  try {
    const rec = await begin(d);
    const day: DayState = await d.day();
    const v = dayView(day);
    assertEquals(v.kind === "step" && v.command, `baton day s1 --record ${rec}`);
  } finally {
    await d.cleanup();
  }
});

Deno.test("concurrent runs: S6 resumes a worker once, S8 consumes an item once", async () => {
  const d = await s6Setup([["w1", "absent", "stopped"]]);
  try {
    const [a, b] = await Promise.all([step(d, "s6"), step(d, "s6")]);
    assert(a.ok && b.ok, `${a.error} ${b.error}`);
    assertEquals(d.runtime.resumes, ["w1"]);
  } finally {
    await d.cleanup();
  }
  const e = await s8Setup([{}, {}]);
  try {
    const rec = (await e.day()).record!;
    const [a, b] = await Promise.all([
      step(e, "s8", {}, { item: "open_ask:a0" }),
      step(e, "s8", {}, { item: "open_ask:a0" }),
    ]);
    assert(a.ok && b.ok, `${a.error} ${b.error}`);
    assertEquals((await e.execs(`day s8 ${rec} open_ask:a0 verdict`)).length, 1);
    assertEquals((await e.execs(`day s8 ${rec} open_ask:a0 consumed`)).length, 1);
    assertEquals((await e.day()).handoff.consumed, 1);
  } finally {
    await e.cleanup();
  }
});

Deno.test("S8: an open_gate item is never resolved without reading the gate store", async () => {
  const gate = {
    id: "open_gate:g-5",
    kind: "open_gate" as const,
    ref: "g-5",
    next_action: CONSUMERS.open_gate,
  };
  const d = await s8Setup([gate]);
  try {
    const none = await step(d, "s8", { verifyGates: undefined });
    assert(!none.ok && none.error!.includes("stays at S8"), none.error);
    const down = await step(d, "s8", { verifyGates: () => Promise.reject(new Error("bd down")) });
    assert(!down.ok);
    assertEquals(((await d.readJson("handoff.json")) as HandoffFile).items[0].consumed, false);
    ok(await step(d, "s8", { verifyGates: () => Promise.resolve(["g-5"]) }), "readable");
    assertEquals(((await d.readJson("handoff.json")) as HandoffFile).items[0].outcome, "open");
  } finally {
    await d.cleanup();
  }
});
