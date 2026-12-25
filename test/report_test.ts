import { assert, assertEquals } from "./deps.ts";
import type { AuditRecord } from "../src/audit/audit.ts";
import type { DeliveryEvent, IssuedEvent, LogEvent, StallEvent } from "../src/log/actions.ts";
import {
  type DispatchDelay,
  dispatchDelaysFrom,
  percentile,
  r10NoJudgment,
  r13Rollover,
  r14EmptyWakeups,
  r15UserInputSeen,
  r3Interventions,
  r6StallToProgress,
} from "../src/report/metrics.ts";

const at = (min: number, sec = 0) => new Date(Date.UTC(2026, 0, 1, 0, min, sec)).toISOString();

const issued = (id: string, session: string, min: number, over: Partial<IssuedEvent> = {}) =>
  ({
    type: "issued",
    id,
    role: "worker",
    session,
    kind: "RUN",
    commands: [],
    accepts: [],
    input: { n: 1 },
    issued_at: at(min),
    ...over,
  }) as IssuedEvent;

const notify = (id: string, session: string, min: number, input: unknown = { n: 1 }) =>
  ({
    type: "delivery",
    id,
    session,
    channel: "notify",
    text_hash: "h",
    delivered_at: at(min),
    input,
  }) as DeliveryEvent;

// ---- R3 ----------------------------------------------------------------------

Deno.test("R3 table", () => {
  const item = (id: string, request: string | null, over = {}) => ({
    id,
    source: "human_turn" as const,
    at: at(1),
    request,
    ...over,
  });
  const ok = { coverageComplete: true };
  assertEquals(r3Interventions([], ok).status, "pass");
  assertEquals(r3Interventions([item("a", "r1")], ok).status, "pass");
  assertEquals(r3Interventions([item("a", "r1"), item("b", "r2")], ok).status, "pass");
  const two = r3Interventions([item("a", "r1"), item("b", "r1")], ok);
  assertEquals([two.status, two.overLimit], ["fail", ["r1"]]);
  // the turn that starts a request is not an intervention
  assertEquals(
    r3Interventions([item("a", "r1"), item("b", "r1", { newRequest: true })], ok).total,
    1,
  );
  // unmatched ones are listed and never a pass
  const un = r3Interventions([item("a", null)], ok);
  assertEquals([un.status, un.unmatched.length], ["unknown", 1]);
  // incomplete coverage is unknown, not pass
  assertEquals(r3Interventions([], { coverageComplete: false }).status, "unknown");
  // a violation stays a fail even with unmatched items and missing coverage
  assertEquals(
    r3Interventions([item("a", "r1"), item("b", "r1"), item("c", null)], {
      coverageComplete: false,
    }).status,
    "fail",
  );
});

// ---- R6 ----------------------------------------------------------------------

const stallPair = (session: string, sinceMin: number, startedMin?: number): StallEvent[] => {
  const open: StallEvent = {
    type: "stall",
    session,
    phase: "open",
    at: at(sinceMin),
    since: at(sinceMin),
  };
  if (startedMin === undefined) return [open];
  return [open, {
    type: "stall",
    session,
    phase: "close",
    at: at(startedMin),
    since: at(sinceMin),
    started_at: at(startedMin),
    resolved: "started",
  }];
};

Deno.test("percentile is nearest-rank", () => {
  assertEquals(percentile([], 0.95), undefined);
  assertEquals(percentile([5], 0.95), 5);
  assertEquals(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 0.95), 10);
  assertEquals(percentile(Array.from({ length: 20 }, (_, i) => i + 1), 0.95), 19);
});

Deno.test("R6 table: p95, max, open stalls, cleared, nothing observed", () => {
  const now = at(59);
  // 20 stalls of 1..20 minutes: p95 = 19 min > 15 -> fail
  const many: LogEvent[] = [];
  for (let i = 1; i <= 20; i++) many.push(...stallPair(`s${i}`, 0, i));
  const bad = r6StallToProgress(many, { now, ticksObserved: 5 });
  assertEquals([bad.status, bad.n, bad.p95Ms, bad.maxMs], ["fail", 20, 19 * 60_000, 20 * 60_000]);

  // 19 stalls of 5 min and one of 14 min: p95 = 5 min, max 14 -> pass
  const good: LogEvent[] = [];
  for (let i = 0; i < 19; i++) good.push(...stallPair(`s${i}`, 0, 5));
  good.push(...stallPair("x", 0, 14));
  assertEquals(r6StallToProgress(good, { now, ticksObserved: 1 }).status, "pass");

  // one stall above 60 minutes fails even when p95 is fine (all must be <= 60)
  const long: LogEvent[] = [];
  for (let i = 0; i < 30; i++) long.push(...stallPair(`s${i}`, 0, 1));
  long.push(...stallPair("slow", 0, 61));
  const l = r6StallToProgress(long, { now: at(59, 59), ticksObserved: 1 });
  assertEquals([l.status, l.maxMs], ["fail", 61 * 60_000]);

  // still open and young: unknown; open and older than 60 min: fail
  assertEquals(r6StallToProgress(stallPair("a", 50), { now, ticksObserved: 1 }).status, "unknown");
  assertEquals(
    r6StallToProgress(stallPair("a", 0), {
      now: new Date(Date.UTC(2026, 0, 1, 1, 1)).toISOString(),
      ticksObserved: 1,
    }).status,
    "fail",
  );

  // a cleared stall lasted until its close event and counts as a duration; no ticks and nothing
  // recorded is unknown
  const clearedAfter = (min: number): StallEvent[] => [
    { type: "stall", session: "a", phase: "open", at: at(0), since: at(0) },
    {
      type: "stall",
      session: "a",
      phase: "close",
      at: at(min),
      since: at(0),
      resolved: "cleared",
    },
  ];
  const c = r6StallToProgress(clearedAfter(1), { now, ticksObserved: 3 });
  assertEquals([c.status, c.n, c.cleared, c.maxMs], ["pass", 1, 1, 60_000]);
  // a cleared stall of 3 hours fails the 60-minute limit; one of 20 minutes fails p95
  const longCleared = r6StallToProgress(clearedAfter(180), { now, ticksObserved: 3 });
  assertEquals([longCleared.status, longCleared.maxMs], ["fail", 180 * 60_000]);
  assertEquals(r6StallToProgress(clearedAfter(20), { now, ticksObserved: 3 }).status, "fail");
  // many short started stalls plus one cleared long one: the cleared one is in the p95 / max
  const mixed: LogEvent[] = [...clearedAfter(61)];
  for (let i = 0; i < 30; i++) mixed.push(...stallPair(`s${i}`, 0, 1));
  assertEquals(r6StallToProgress(mixed, { now, ticksObserved: 3 }).status, "fail");
  assertEquals(r6StallToProgress([], { now, ticksObserved: 0 }).status, "unknown");
  assertEquals(r6StallToProgress([], { now, ticksObserved: 2 }).status, "pass");
});

// ---- R10 ---------------------------------------------------------------------

const audited = (unclassified = 0) => ({
  session: "w1",
  path_hash: "0".repeat(64),
  offset: 10,
  turns: 1,
  tool_uses: 1,
  matched_commands: 0,
  unclassified,
  malformed: 0,
  subagents: { files: 0, since: null, pending_bytes: 0, tool_uses: 0 },
});
const run = (missing: string[] = [], sessions = [audited()]): AuditRecord => ({
  type: "audit_run",
  key: "r",
  at: at(1),
  sessions,
  missing,
});
const off = (k: string): AuditRecord => ({
  type: "offtable",
  key: k,
  session: "w1",
  at: at(1),
  category: "git",
  program: "git",
  command: "0".repeat(64),
});

Deno.test("R10 (a): malformed transcript lines make it unknown, never pass; off-table stays fail", () => {
  const ev: LogEvent[] = [issued("a", "w1", 1)];
  const bad = (n: number) => [{ ...audited(), malformed: n }];
  const r = r10NoJudgment([run([], bad(1))], ev);
  assertEquals(r.status, "unknown");
  assert(r.reasons.some((x) => x.includes("malformed")));
  // an earlier run's malformed lines still count
  assertEquals(r10NoJudgment([run([], bad(2)), run()], ev).status, "unknown");
  assertEquals(r10NoJudgment([run([], bad(0))], ev).status, "pass");
  assertEquals(r10NoJudgment([run([], bad(1)), off("o1")], ev).status, "fail");
});

Deno.test("R10 (a) table", () => {
  const ev: LogEvent[] = [issued("a", "w1", 1)];
  assertEquals(r10NoJudgment([run()], ev).status, "pass");
  assertEquals(r10NoJudgment([run(), off("o1")], ev).status, "fail");
  assertEquals(r10NoJudgment([], ev).status, "unknown", "no audit run is not a pass");
  assertEquals(
    r10NoJudgment([run(["w2"])], ev).status,
    "unknown",
    "a transcript not read is not a pass",
  );
  assertEquals(r10NoJudgment([run()], []).status, "unknown", "nothing observed");
  assertEquals(
    r10NoJudgment([run([], [])], ev).status,
    "unknown",
    "an audit over zero sessions is not a pass",
  );
  assertEquals(
    r10NoJudgment([run([], [audited(2)])], ev).status,
    "unknown",
    "unclassified commands are not a pass",
  );
  // an earlier run's unclassified commands still count in the window
  assertEquals(r10NoJudgment([run([], [audited(1)]), run()], ev).status, "unknown");
  const u = r10NoJudgment([run([], [audited(2)])], ev);
  assertEquals([u.unclassified, u.auditedSessions], [2, 1]);
  // an off-table command still fails, whatever else is unknown
  assertEquals(r10NoJudgment([run([], [audited(2)]), off("o1")], ev).status, "fail");
});

Deno.test("R10 (b) table: judgment needs RULE_REVIEW next and no existing rule", () => {
  const judge = (id: string, min: number) =>
    issued(id, "w1", min, { kind: "WORK", detail: "judge" });
  const reviewed: LogEvent[] = [judge("j", 1), issued("rr", "w1", 2, { kind: "RULE_REVIEW" })];
  const noRule = { hasRule: () => false };
  assertEquals(r10NoJudgment([run()], reviewed, noRule).status, "pass");
  assertEquals(r10NoJudgment([run()], reviewed, { hasRule: () => true }).status, "fail");
  assertEquals(r10NoJudgment([run()], reviewed).status, "unknown", "rule store not available");
  const skipped: LogEvent[] = [judge("j", 1), issued("x", "w1", 2, { kind: "RUN" })];
  assertEquals(r10NoJudgment([run()], skipped, noRule).status, "fail");
  assertEquals(
    r10NoJudgment([run()], [judge("j", 1)], noRule).status,
    "unknown",
    "review still pending",
  );
});

// ---- R13 ---------------------------------------------------------------------

Deno.test("R13 table", () => {
  const roll = (id: string, detail?: string, input: unknown = {}) =>
    issued(id, "w1", 1, { kind: "ROLLOVER", detail, input });
  const delay = (over: Partial<DispatchDelay> = {}): DispatchDelay => ({
    task: "t-1",
    since: at(1),
    canAction: true,
    capacity: true,
    reason: "no_slot",
    ...over,
  });
  const p1 = { predicate: { reason: 1, context: "unknown", open_tasks: 0 } };
  const p2 = { predicate: { reason: 2, context: "near", open_tasks: 1 } };
  const r13 = (e: ReturnType<typeof roll>) => r13Rollover([e], []).status;
  // a recorded predicate that justifies the reason passes
  assertEquals(r13(roll("r", "1", p1)), "pass");
  assertEquals(r13(roll("r", "2", p2)), "pass");
  assertEquals(r13(roll("r", undefined, p2)), "pass", "the reason read from the predicate");
  // a predicate that does not justify it fails: reason 2 needs near, reason 1 needs no open task
  for (const context of ["far", "unknown"]) {
    assertEquals(r13(roll("r", "2", { predicate: { ...p2.predicate, context } })), "fail", context);
  }
  assertEquals(r13(roll("r", "1", { predicate: { ...p1.predicate, open_tasks: 1 } })), "fail");
  assertEquals(r13(roll("r", "2", p1)), "fail", "detail and predicate name different reasons");
  assertEquals(r13(roll("r", "3")), "fail");
  // a rollover whose predicate is missing or incomplete is unknown, never a pass
  assertEquals(r13(roll("r", "1")), "unknown", "no recorded predicate");
  assertEquals(r13(roll("r", "2", {})), "unknown", "no recorded predicate");
  assertEquals(r13(roll("r", "2", { predicate: { reason: 2 } })), "unknown", "no context");
  assertEquals(r13(roll("r", "1", { predicate: { reason: 1 } })), "unknown", "no open_tasks");
  assertEquals(r13(roll("r", "1", { predicate: { open_tasks: "0" } })), "unknown");
  assertEquals(r13(roll("r")), "unknown", "no reason at all");
  assertEquals(r13Rollover([roll("r", "1", p1), roll("s", "2", {})], []).status, "unknown");
  assertEquals(
    r13Rollover([roll("r", "2", { predicate: { reason: 2, context: "far" } }), roll("s")], [])
      .status,
    "fail",
    "a fail outranks an unknown",
  );
  assertEquals(r13Rollover([], undefined).status, "unknown", "dispatch delays not observed");
  assertEquals(r13Rollover([], [delay()]).status, "pass");
  assertEquals(r13Rollover([], [delay({ reason: "context_size" })]).status, "fail");
  assertEquals(
    r13Rollover([], [delay({ reason: "context_size", capacity: false })]).status,
    "pass",
  );
  assertEquals(r13Rollover([], [delay({ reason: undefined })]).status, "unknown");
  assertEquals(
    r13Rollover([], [delay({ reason: "context_size", canAction: undefined })]).status,
    "unknown",
    "a context-size hold with an unknown fact",
  );
  assertEquals(
    r13Rollover([], [delay({ canAction: undefined, capacity: undefined })]).status,
    "pass",
    "a hold for a known reason other than context size needs no other fact",
  );
});

Deno.test("R13: delays built from L1 WAITs (the report CLI passes them)", () => {
  const wait = (id: string, detail: string | undefined, over: Record<string, unknown> = {}) =>
    issued(id, "orch", 1, { kind: "WAIT", detail, ...over });
  // no hold recorded: observed, none, pass
  assertEquals(dispatchDelaysFrom([]), []);
  assertEquals(r13Rollover([], dispatchDelaysFrom([])).status, "pass");
  // holds for dispatch reasons are listed with their reason and counted
  const events = [
    wait("a", "no_capacity", { task: "t-1" }),
    wait("b", "usage_throttled"),
    wait("c", "epic_dispatch_limit"),
    wait("d", "usage_throttled"),
    wait("e", "nothing_to_do"), // not a dispatch wait source: not a hold
    issued("f", "orch", 1, { kind: "STOP", detail: "no_capacity" }),
  ];
  const delays = dispatchDelaysFrom(events);
  assertEquals(delays.map((d) => d.reason), [
    "no_capacity",
    "usage_throttled",
    "epic_dispatch_limit",
    "usage_throttled",
  ]);
  assertEquals(delays[0].task, "t-1");
  assertEquals(delays[0].capacity, false);
  const r = r13Rollover([], delays);
  assertEquals(r.status, "pass");
  assertEquals(r.heldBack, { no_capacity: 1, usage_throttled: 2, epic_dispatch_limit: 1 });
  // a hold whose reason is unknown (the store was down) stays unknown
  const down = dispatchDelaysFrom([wait("g", "dispatch_unavailable")]);
  assertEquals(down[0].reason, undefined);
  assertEquals(r13Rollover([], down).status, "unknown");
  // a recorded context_size hold with work and capacity is still a fail
  assertEquals(
    r13Rollover([], [{
      task: "t",
      since: at(1),
      canAction: true,
      capacity: true,
      reason: "context_size",
    }])
      .status,
    "fail",
  );
});

// ---- R14 ---------------------------------------------------------------------

Deno.test("R14 table: only an unchanged snapshot makes a wake-up empty", () => {
  const t = { ticksObserved: 1 };
  // WAIT with the same snapshot: empty
  const empty = r14EmptyWakeups([notify("d", "w1", 1), issued("a", "w1", 2, { kind: "WAIT" })], t);
  assertEquals([empty.status, empty.emptyWakeups], ["fail", ["d"]]);
  // WAIT but the input changed in between: not empty
  assertEquals(
    r14EmptyWakeups(
      [notify("d", "w1", 1), issued("a", "w1", 2, { kind: "WAIT", input: { n: 2 } })],
      t,
    ).status,
    "pass",
  );
  // key order of the snapshot does not matter
  assertEquals(
    r14EmptyWakeups(
      [
        notify("d", "w1", 1, { a: 1, b: 2 }),
        issued("a", "w1", 2, { kind: "WAIT", input: { b: 2, a: 1 } }),
      ],
      t,
    ).status,
    "fail",
  );
  // a CAN action at the first next: a useful wake-up
  assertEquals(
    r14EmptyWakeups([notify("d", "w1", 1), issued("a", "w1", 2, { kind: "RUN" })], t).status,
    "pass",
  );
  // the same STOP it already received: empty; a first STOP: not
  const stop = (id: string, min: number) =>
    issued(id, "w1", min, { kind: "STOP", detail: "day_end" });
  assertEquals(
    r14EmptyWakeups([stop("s0", 0), notify("d", "w1", 1), stop("s1", 2)], t).status,
    "fail",
  );
  assertEquals(r14EmptyWakeups([notify("d", "w1", 1), stop("s1", 2)], t).status, "pass");
  // no first next yet, or no snapshot: unknown, never a pass
  assertEquals(r14EmptyWakeups([notify("d", "w1", 1)], t).status, "unknown");
  const bare = { ...notify("d", "w1", 1), input: undefined };
  assertEquals(
    r14EmptyWakeups([bare, issued("a", "w1", 2, { kind: "WAIT" })], t).status,
    "unknown",
  );
  // another session's action is not the first next
  assertEquals(
    r14EmptyWakeups([notify("d", "w1", 1), issued("a", "w2", 2, { kind: "WAIT" })], t).status,
    "unknown",
  );
  // nothing observed at all
  assertEquals(r14EmptyWakeups([], { ticksObserved: 0 }).status, "unknown");
  assertEquals(r14EmptyWakeups([], t).status, "pass");
});

// ---- R15 ---------------------------------------------------------------------

Deno.test("R15 table", () => {
  const ok = { coverageComplete: true };
  const inp = { id: "h1", owner: "w1", at: at(1) };
  const act = (min: number, refs: string[], session = "w1") => ({
    session,
    issued_at: at(min),
    refs,
  });
  assertEquals(r15UserInputSeen([inp], [act(2, ["h1"])], ok).status, "pass");
  const miss = r15UserInputSeen([inp], [act(2, [])], ok);
  assertEquals([miss.status, miss.unreferenced], ["fail", ["h1"]]);
  // only the owner's NEXT action counts: a later one referencing it does not rescue it
  assertEquals(r15UserInputSeen([inp], [act(2, []), act(3, ["h1"])], ok).status, "fail");
  // no action since: pending, unknown
  const pend = r15UserInputSeen([inp], [act(0, ["h1"])], ok);
  assertEquals([pend.status, pend.pending], ["unknown", ["h1"]]);
  // another session's action does not count
  assertEquals(r15UserInputSeen([inp], [act(2, ["h1"], "w2")], ok).status, "unknown");
  assertEquals(r15UserInputSeen([], [], ok).status, "pass");
  assertEquals(r15UserInputSeen([], [], { coverageComplete: false }).status, "unknown");
});
