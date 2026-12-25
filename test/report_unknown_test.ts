// fix35: unknown propagation. Take a fully observed baseline where every row has its expected
// figure, remove ONE input at a time (an audit session, a telemetry metric, a request field, a
// supplied value, a RECEIVE event, the registry, the policy file ...) and assert that every row
// that consumes that input is `unknown`: never `pass`, never a number computed from partial data.
// A row may stay `fail` only where the baseline itself is a positively observed fail (R11).
//
// A row cannot be added without being listed here: the last test checks R1..R16 each appear in the
// baseline and in at least one removal.

import { assertEquals } from "./deps.ts";
import type { AuditRecord } from "../src/audit/audit.ts";
import type { IssuedEvent, LogEvent } from "../src/log/actions.ts";
import type { RequestView } from "../src/request/store.ts";
import type { Rule } from "../src/rules/store.ts";
import { computeReport, type ReportInput } from "../src/report/report.ts";

const at = (min: number) => new Date(Date.UTC(2030, 0, 1, 0, min)).toISOString();

const auditedSession = (session: string, malformed = 0) => ({
  session,
  path_hash: "p",
  offset: 0,
  turns: 1,
  tool_uses: 0,
  matched_commands: 0,
  unclassified: 0,
  malformed,
  subagents: { files: 0, since: null, pending_bytes: 0, tool_uses: 0 },
});

const issued = (id: string, over: Partial<IssuedEvent>): LogEvent => ({
  type: "issued",
  id,
  role: "orchestrator",
  session: "o1",
  kind: "WORK",
  commands: [],
  accepts: [],
  input: { n: 2 },
  issued_at: at(2),
  ...over,
} as IssuedEvent);

const KEY = "k".repeat(64);
const KEY2 = "j".repeat(64);

const ruleOf = (over: Partial<Rule> = {}): Rule => ({
  id: "rule:rr1",
  key: KEY,
  key_text: "kt",
  kind: "k",
  condition: "c",
  scope: "s",
  exceptions: "e",
  outcome: "o",
  source: "gate",
  status: "active",
  created_by: "rr1",
  created_at: at(11),
  ...over,
});

function baseline(): ReportInput {
  const events: LogEvent[] = [
    {
      type: "receive_class",
      action: "a1",
      session: "o1",
      turn: "t1",
      token: "new_request",
      request: "r1",
      at: at(1),
    },
    issued("i1", { refs: ["t1"] }),
    {
      type: "delivery",
      id: "d1",
      session: "o1",
      channel: "notify",
      text_hash: "h",
      delivered_at: at(1),
      input: { n: 1 },
    },
    issued("ir", {
      role: "worker",
      session: "w1",
      kind: "ROLLOVER",
      detail: "1",
      input: { predicate: { reason: 1, context: "unknown", open_tasks: 0 } },
      issued_at: at(3),
    }),
    issued("ir2", {
      role: "worker",
      session: "w1",
      kind: "ROLLOVER",
      detail: "2",
      input: { predicate: { reason: 2, context: "near", open_tasks: 1 } },
      issued_at: at(3),
    }),
    issued("is", {
      role: "worker",
      session: "w1",
      kind: "STOP",
      detail: "bogus",
      input: null,
      issued_at: at(4),
    }),
    { type: "stall", session: "o1", phase: "open", at: at(10), since: at(10) },
    {
      type: "stall",
      session: "o1",
      phase: "close",
      at: at(15),
      since: at(10),
      started_at: at(15),
      resolved: "started",
    },
    // a gate flow: lookup miss -> ASK -> gate opened -> answer -> RULE_REVIEW done (rule)
    {
      type: "precedent",
      session: "o1",
      action: "ask1",
      key: KEY,
      kind: "k",
      hit: false,
      at: at(6),
    },
    issued("ask1", {
      kind: "ASK",
      detail: "t2",
      input: { ask: { key: KEY } },
      issued_at: at(7),
    }),
    { type: "exec", id: "ask1", session: "o1", command: "gate open g1", ok: true, at: at(8) },
    {
      type: "receive_ref",
      action: "rcv2",
      session: "o1",
      turn: "t3",
      ref_kind: "answer",
      target: "g1",
      at: at(9),
    },
    {
      type: "gate_closed",
      gate: "g1",
      session: "o1",
      token: "A",
      actor: "user",
      at: at(9),
      source: "baton",
    },
    issued("rr1", { kind: "RULE_REVIEW", detail: "gate:g1", task: "g1", issued_at: at(10) }),
    { type: "done", id: "rr1", done_at: at(11), result: "rule" },
    // a fallback judgment on a scene with no rule, followed by its RULE_REVIEW (R10 b)
    issued("j1", { kind: "WORK", detail: "judge", refs: [`key:${KEY2}`], issued_at: at(40) }),
    issued("rj1", { kind: "RULE_REVIEW", detail: "judge:j1", issued_at: at(41) }),
  ];
  const audit: AuditRecord[] = [
    {
      type: "audit_run",
      key: "run1",
      at: at(5),
      sessions: [auditedSession("o1"), auditedSession("w1")],
      missing: [],
    },
    {
      type: "human_turn",
      key: "t1",
      session: "o1",
      at: at(1),
      text_hash: "h",
      source: "user",
      request: null,
    },
  ];
  const request = {
    id: "r1",
    title: "r1",
    valid: true,
    problems: [],
    createdBy: "RECEIVE:a1",
    beadsStatus: "closed",
    acceptedAt: at(20),
    state: { st: "Accepted", crit: "c", due: at(600), rejections: 0, wh: 0, received: true },
  } as RequestView;
  const usage = (session: string) => ({
    session,
    costUsd: 2,
    tokensTotal: 5,
    costObserved: true,
    tokensObserved: true,
  });
  return {
    now: at(30),
    policy: { orchestrator_midday_rollover: "prohibited" },
    events,
    audit,
    rules: [ruleOf()],
    requests: [request],
    telemetry: {
      observed: true,
      badLines: 0,
      droppedPoints: 0,
      sessions: new Map([["t-o1", usage("t-o1")], ["t-w1", usage("t-w1")]]),
    } as never,
    sessions: [{ id: "o1", telemetryId: "t-o1" }, { id: "w1", telemetryId: "t-w1" }],
    ticksObserved: 5,
    delays: [],
    l3Events: [],
    supplied: {
      weeklyShare: 0.5,
      meteredUsdMonth: 100,
      incidents: 0,
      baselineCostPerRequestUsd: 10,
      baselineTokensPerTask: 100,
      crons: { before: 1, after: 1 },
      standingTasks: { before: 1, after: 1 },
    },
  };
}

const ROWS = Array.from({ length: 16 }, (_, i) => `R${i + 1}`);

const expectedBaseline: Record<string, unknown> = {
  R1: 1,
  R2: 1,
  R3: "pass",
  R4: "pass",
  R5: "pass",
  R6: "pass",
  R7: "pass",
  R8: "pass",
  R9: "pass",
  R10: "pass",
  R11: "fail", // a positively observed STOP outside the closed reasons; (2)/(3) are never observed
  R12: "n/a",
  R13: "pass",
  R14: "pass",
  R15: "pass",
  R16: "pass",
};

const values = (i: ReportInput) => Object.fromEntries(computeReport(i).map((r) => [r.id, r.value]));

const sup = (i: ReportInput) => i.supplied as Record<string, unknown>;
const request = (i: ReportInput) =>
  i.requests![0] as unknown as Record<string, unknown> & {
    state: Record<string, unknown>;
  };
const runs = (i: ReportInput) =>
  i.audit.filter((r) => r.type === "audit_run") as Extract<AuditRecord, { type: "audit_run" }>[];
const usageOf = (i: ReportInput, id: string) =>
  (i.telemetry as unknown as { sessions: Map<string, Record<string, unknown>> }).sessions.get(id)!;
const dropEvent = (i: ReportInput, pred: (e: LogEvent) => boolean) => {
  i.events = i.events.filter((e) => !pred(e));
};

const AUDIT_ROWS = ["R2", "R3", "R10", "R15"];
const REQUEST_ROWS = ["R1", "R2", "R3", "R8"];

interface Removal {
  name: string;
  apply: (i: ReportInput) => void;
  affects: string[];
}

const removals: Removal[] = [
  // ---- audit coverage
  {
    name: "audit session o1 absent from every run",
    apply: (i) => runs(i).forEach((r) => r.sessions = r.sessions.filter((s) => s.session !== "o1")),
    affects: AUDIT_ROWS,
  },
  {
    name: "audit session w1 absent from every run",
    apply: (i) => runs(i).forEach((r) => r.sessions = r.sessions.filter((s) => s.session !== "w1")),
    affects: AUDIT_ROWS,
  },
  {
    name: "no audit run at all",
    apply: (i) => i.audit = i.audit.filter((r) => r.type !== "audit_run"),
    affects: AUDIT_ROWS,
  },
  {
    name: "a transcript of the last run was not read",
    apply: (i) => runs(i)[0].missing = ["w1"],
    affects: AUDIT_ROWS,
  },
  {
    name: "a malformed transcript line",
    apply: (i) => runs(i)[0].sessions[1] = auditedSession("w1", 1),
    affects: AUDIT_ROWS,
  },
  {
    name: "the session registry (L6)",
    apply: (i) => i.sessions = [],
    affects: [...AUDIT_ROWS, "R8", "R11"],
  },
  {
    name: "a registered session that was never audited",
    apply: (i) => i.sessions = [...i.sessions, { id: "w9", telemetryId: "t-w9" }],
    affects: [...AUDIT_ROWS, "R8", "R11"],
  },
  {
    name: "the user-authored L3 events input",
    apply: (i) => i.l3Events = undefined,
    affects: ["R2", "R3", "R15"],
  },
  // ---- telemetry
  { name: "telemetry file", apply: (i) => i.telemetry = undefined, affects: ["R8", "R11"] },
  {
    name: "telemetry cost of o1",
    apply: (i) => usageOf(i, "t-o1").costObserved = false,
    affects: ["R8"],
  },
  {
    name: "telemetry tokens of w1",
    apply: (i) => usageOf(i, "t-w1").tokensObserved = false,
    affects: ["R11"],
  },
  {
    name: "telemetry of session w1",
    apply: (i) =>
      (i.telemetry as never as { sessions: Map<string, unknown> }).sessions.delete("t-w1"),
    affects: ["R8", "R11"],
  },
  {
    name: "telemetry lines dropped",
    apply: (i) => (i.telemetry as unknown as Record<string, unknown>).badLines = 1,
    affects: ["R8", "R11"],
  },
  {
    name: "telemetry points dropped",
    apply: (i) => (i.telemetry as unknown as Record<string, unknown>).droppedPoints = 1,
    affects: ["R8", "R11"],
  },
  // ---- request fields
  { name: "the task store (L3)", apply: (i) => i.requests = undefined, affects: REQUEST_ROWS },
  {
    name: "request_accepted_at",
    apply: (i) => request(i).acceptedAt = undefined,
    affects: REQUEST_ROWS,
  },
  {
    name: "request_accepted_at malformed",
    apply: (i) => request(i).acceptedAt = "not a time",
    affects: REQUEST_ROWS,
  },
  {
    name: "request due malformed",
    apply: (i) => request(i).state.due = "tomorrow",
    affects: REQUEST_ROWS,
  },
  { name: "request criteria", apply: (i) => request(i).state.crit = "", affects: REQUEST_ROWS },
  {
    name: "request state (pending)",
    apply: (i) => request(i).state.st = "Received",
    affects: ["R1", "R2", "R8"],
  },
  { name: "request task valid", apply: (i) => request(i).valid = false, affects: REQUEST_ROWS },
  {
    name: "the L1 RECEIVE new_request event",
    apply: (i) => dropEvent(i, (e) => e.type === "receive_class"),
    affects: REQUEST_ROWS,
  },
  // ---- other L1 events
  {
    name: "the orchestrator's action after the notify and the turn",
    // every action o1 was issued (the gate flow's ASK and RULE_REVIEW come later than the notify)
    apply: (i) =>
      dropEvent(i, (e) => e.type === "issued" && ["i1", "ask1", "rr1", "j1", "rj1"].includes(e.id)),
    affects: ["R14", "R15"],
  },
  {
    name: "the notify input snapshot",
    apply: (i) => {
      const d = i.events.find((e) => e.type === "delivery") as unknown as Record<string, unknown>;
      delete d.input;
    },
    affects: ["R14"],
  },
  {
    name: "the stall close event",
    apply: (i) => dropEvent(i, (e) => e.type === "stall" && e.phase === "close"),
    affects: ["R6"],
  },
  {
    name: "the rollover reason (detail and predicate)",
    apply: (i) => {
      const e = i.events.find((x) => x.type === "issued" && x.id === "ir") as IssuedEvent;
      delete e.detail;
      e.input = {};
    },
    affects: ["R13"],
  },
  {
    name: "the rollover predicate record (reason 1)",
    apply: (i) => {
      const e = i.events.find((x) => x.type === "issued" && x.id === "ir") as IssuedEvent;
      e.input = {};
    },
    affects: ["R13"],
  },
  {
    name: "the rollover predicate open_tasks (reason 1)",
    apply: (i) => {
      const e = i.events.find((x) => x.type === "issued" && x.id === "ir") as IssuedEvent;
      delete (e.input as { predicate: Record<string, unknown> }).predicate.open_tasks;
    },
    affects: ["R13"],
  },
  {
    name: "the rollover predicate context (reason 2)",
    apply: (i) => {
      const e = i.events.find((x) => x.type === "issued" && x.id === "ir2") as IssuedEvent;
      delete (e.input as { predicate: Record<string, unknown> }).predicate.context;
    },
    affects: ["R13"],
  },
  { name: "the dispatch delays", apply: (i) => i.delays = undefined, affects: ["R13"] },
  { name: "the policy file", apply: (i) => i.policy = undefined, affects: ["R12"] },
  // ---- gates, rules, reviews (R4, R5)
  {
    name: "the rules file (unread or malformed)",
    apply: (i) => i.rules = undefined,
    affects: ["R4", "R10"],
  },
  {
    name: "the scene key on the issued WORK judge event",
    apply: (i) => {
      const e = i.events.find((x) => x.type === "issued" && x.id === "j1") as IssuedEvent;
      e.refs = [];
    },
    affects: ["R10"],
  },
  {
    name: "the precedent lookup event",
    apply: (i) => dropEvent(i, (e) => e.type === "precedent"),
    affects: ["R4"],
  },
  {
    name: "the issued ASK action (its key)",
    apply: (i) => dropEvent(i, (e) => e.type === "issued" && e.id === "ask1"),
    affects: ["R4"],
  },
  {
    name: "the precedent key recorded on the ASK",
    apply: (i) => {
      const e = i.events.find((x) => x.type === "issued" && x.id === "ask1") as IssuedEvent;
      e.input = {};
    },
    affects: ["R4"],
  },
  {
    name: "the RULE_REVIEW done event",
    apply: (i) => dropEvent(i, (e) => e.type === "done" && e.id === "rr1"),
    affects: ["R5"],
  },
  {
    name: "the RULE_REVIEW issued event and its done",
    // (the later judgment actions go too: with them present, a skipped review is a fail)
    apply: (i) => dropEvent(i, (e) => "id" in e && ["rr1", "j1", "rj1"].includes(e.id ?? "")),
    affects: ["R5"],
  },
  {
    name: "the gate_closed and the answer reference (no decision observed)",
    apply: (i) => dropEvent(i, (e) => e.type === "gate_closed" || e.type === "receive_ref"),
    affects: ["R5"],
  },
  // ---- supplied values
  { name: "supplied incidents", apply: (i) => delete sup(i).incidents, affects: ["R9"] },
  { name: "supplied crons", apply: (i) => delete sup(i).crons, affects: ["R16"] },
  { name: "supplied standingTasks", apply: (i) => delete sup(i).standingTasks, affects: ["R16"] },
  { name: "supplied weeklyShare", apply: (i) => delete sup(i).weeklyShare, affects: ["R7"] },
  {
    name: "supplied meteredUsdMonth",
    apply: (i) => delete sup(i).meteredUsdMonth,
    affects: ["R7"],
  },
  // supplied baselineCostPerRequestUsd is deliberately not here: the baseline is not an input of the
  // R8 figure (observed cost / accepted requests), only of its judgment, so without it the report
  // still prints the fully observed figure (see the last test).
  {
    name: "supplied baselineTokensPerTask",
    apply: (i) => delete sup(i).baselineTokensPerTask,
    affects: ["R11"],
  },
  {
    name: "the whole supplied file",
    apply: (i) => i.supplied = undefined,
    affects: ["R7", "R9", "R16"],
  },
];

Deno.test("R8 without a baseline prints the fully observed figure, not a judgment", () => {
  const i = baseline();
  delete sup(i).baselineCostPerRequestUsd;
  assertEquals(values(i).R8, 4);
});

Deno.test("baseline: every row has its fully observed figure", () => {
  assertEquals(values(baseline()), expectedBaseline);
});

Deno.test("unknown propagation: removing one input never leaves a pass or a computed number", () => {
  for (const rm of removals) {
    const i = baseline();
    rm.apply(i);
    const v = values(i);
    for (const id of rm.affects) {
      const allowed = expectedBaseline[id] === "fail" ? ["unknown", "fail"] : ["unknown"];
      if (!allowed.includes(v[id] as string)) {
        throw new Error(`${rm.name}: ${id} is ${JSON.stringify(v[id])}, expected ${allowed}`);
      }
    }
  }
});

Deno.test("unknown propagation: the table covers R1..R16 and no removal is a no-op", () => {
  const covered = new Set(removals.flatMap((r) => r.affects));
  for (const id of ROWS) {
    if (!covered.has(id)) throw new Error(`no removal exercises ${id}`);
  }
  assertEquals(computeReport(baseline()).map((r) => r.id), ROWS);
  // every removal changes at least one affected row away from its baseline (the table is live)
  for (const rm of removals) {
    const i = baseline();
    rm.apply(i);
    const v = values(i);
    const changed = rm.affects.some((id) => v[id] !== expectedBaseline[id]);
    // R11 stays `fail` through removals that only touch its unknown parts
    if (!changed && !rm.affects.every((id) => id === "R11")) {
      throw new Error(`${rm.name}: no affected row changed`);
    }
  }
});

Deno.test("R10: a positively observed off-table command fails whatever the coverage; a pass needs every registered session audited", () => {
  const off: AuditRecord = {
    type: "offtable",
    key: "k",
    session: "o1",
    at: at(6),
    category: "git",
    program: "git",
    command: "x",
  } as AuditRecord;
  const partial = baseline();
  runs(partial)[0].sessions = runs(partial)[0].sessions.filter((s) => s.session === "o1");
  assertEquals(values(partial).R10, "unknown");
  partial.audit.push(off);
  assertEquals(values(partial).R10, "fail");
  const full = baseline();
  full.audit.push(off);
  assertEquals(values(full).R10, "fail");
});

Deno.test("R10(b): a judgment on a scene that already had a rule fails; its own review's rule does not", () => {
  const had = baseline();
  had.rules = [
    ...had.rules!,
    ruleOf({ id: "rule:old", key: KEY2, created_by: "old", created_at: at(20) }),
  ];
  assertEquals(values(had).R10, "fail");
  const own = baseline();
  own.rules = [
    ...own.rules!,
    ruleOf({ id: "rule:rj1", key: KEY2, created_by: "rj1", created_at: at(42) }),
  ];
  assertEquals(values(own).R10, "pass");
});

Deno.test("R2: an accepted request without a valid acceptance timestamp is not a late acceptance", () => {
  for (const bad of [undefined, "", "garbage", "2030-01-01"]) {
    const i = baseline();
    request(i).acceptedAt = bad;
    const r2 = computeReport(i).find((r) => r.id === "R2")!;
    assertEquals(r2.value, "unknown");
    assertEquals(r2.observed, false);
    const unusable = (r2.evidence as { unusableRequests: { id: string; problems: string[] }[] })
      .unusableRequests;
    assertEquals(unusable[0].id, "r1");
    assertEquals(unusable[0].problems.some((p) => p.includes("request_accepted_at")), true);
  }
  // a valid but late acceptance is a positively observed zero on-time
  const late = baseline();
  request(late).acceptedAt = at(700);
  assertEquals(values(late).R2, 0);
});
