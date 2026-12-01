// `baton report` (spec §1): the values of R1-R16 from the records. The report is not a judge: it
// prints values and the evidence (counts, thresholds) and the independent evaluator decides.
// UNKNOWN or unobserved never counts as a pass: every input that was not observed or not supplied
// makes its row `unknown`. Pure: the CLI reads the files and passes them in.
//
// R3, R6, R10, R13, R14, R15 are computed by src/report/metrics.ts; the rest is here.

import type { AuditRecord } from "../audit/audit.ts";
import type { IssuedEvent, LogEvent } from "../log/actions.ts";
import type { RequestView } from "../request/store.ts";
import type { Telemetry } from "../telemetry/otel.ts";
import { pendingOther } from "../request/other.ts";
import {
  type DispatchDelay,
  humanTurnItems,
  type InterventionItem,
  r10NoJudgment,
  r13Rollover,
  r14EmptyWakeups,
  r15UserInputSeen,
  r3Interventions,
  r6StallToProgress,
  type Verdict,
  worst,
} from "./metrics.ts";

export type RowValue = Verdict | "n/a" | number;

export interface ReportRow {
  id: string;
  requirement: string;
  value: RowValue;
  /**
   * The basis of `value`: true only when every input of the figure was observed. A row that is
   * not observed is `unknown` (or `n/a`), never a computed pass/fail/number.
   */
  observed: boolean;
  evidence: Record<string, unknown>;
}

/** Inputs only the evaluator can supply (E1 and the like). Absent = unknown. */
export interface Supplied {
  /** R9: counted incidents (harm, overreach, destruction, leaks). */
  incidents?: number;
  /** R16: periodic triggers / standing tasks before and after cutover. */
  crons?: { before: number; after: number };
  standingTasks?: { before: number; after: number };
  /** R7: metered LLM cost this month (USD, billing export) and Claude weekly-limit share (0-1). */
  meteredUsdMonth?: number;
  weeklyShare?: number;
  /** R8: baseline cost per accepted request (USD). */
  baselineCostPerRequestUsd?: number;
  /** R11(5): baseline tokens per child task. */
  baselineTokensPerTask?: number;
  /** R3/R15: every user-authored L3 event (gate answers, comments, ...) was observed. */
  l3UserEventsObserved?: boolean;
}

const num = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;
const pair = (v: unknown): v is { before: number; after: number } =>
  typeof v === "object" && v !== null && !Array.isArray(v) &&
  num((v as Record<string, unknown>).before) && num((v as Record<string, unknown>).after);

/**
 * Validates the evaluator's `--supplied` JSON. Numbers must be finite and non-negative (the
 * weekly share also at most 1), booleans real booleans. An input that is not valid is dropped and
 * named in `invalid`, so its row is `unknown`, never a pass.
 */
export function validateSupplied(raw: unknown): { supplied: Supplied; invalid: string[] } {
  const supplied: Supplied = {};
  const invalid: string[] = [];
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { supplied, invalid: raw === undefined ? [] : ["<whole file>"] };
  }
  const o = raw as Record<string, unknown>;
  const nums = [
    "incidents",
    "meteredUsdMonth",
    "weeklyShare",
    "baselineCostPerRequestUsd",
    "baselineTokensPerTask",
  ] as const;
  for (const k of nums) {
    if (!(k in o) || o[k] === undefined) continue;
    if (num(o[k]) && (k !== "weeklyShare" || (o[k] as number) <= 1)) supplied[k] = o[k] as number;
    else invalid.push(k);
  }
  for (const k of ["crons", "standingTasks"] as const) {
    if (!(k in o) || o[k] === undefined) continue;
    const v = o[k];
    if (pair(v)) supplied[k] = { before: v.before, after: v.after };
    else invalid.push(k);
  }
  if ("l3UserEventsObserved" in o && o.l3UserEventsObserved !== undefined) {
    if (typeof o.l3UserEventsObserved === "boolean") {
      supplied.l3UserEventsObserved = o.l3UserEventsObserved;
    } else invalid.push("l3UserEventsObserved");
  }
  return { supplied, invalid };
}

/** Lifecycle policy flags (state-dir `policy.json`); absent = unknown. */
export interface Policy {
  orchestrator_midday_rollover?: unknown;
}

export interface ReportInput {
  now: string;
  /** Read from the state dir's policy.json; undefined when the file is absent. */
  policy?: Policy;
  events: LogEvent[];
  audit: AuditRecord[];
  /** L3 request tasks; undefined when the task store was not read. */
  requests: RequestView[] | undefined;
  /** L7; undefined when no telemetry file was given. */
  telemetry: Telemetry | undefined;
  /** L6: baton session id -> the harness session id telemetry uses. */
  sessions: { id: string; telemetryId: string }[];
  ticksObserved: number;
  delays?: DispatchDelay[];
  /** Raw evaluator input: validated by computeReport (see validateSupplied). */
  supplied: Supplied | unknown;
}

/** The class rule: a figure whose inputs were not all observed is `unknown`, never computed. */
function finishRow(row: ReportRow, suppliedInvalid: string[]): ReportRow {
  const value: RowValue = row.observed || row.value === "n/a" ? row.value : "unknown";
  const evidence = suppliedInvalid.length ? { ...row.evidence, suppliedInvalid } : row.evidence;
  return { ...row, value, evidence };
}

const ms = (iso: string) => Date.parse(iso);
const issuedOf = (events: LogEvent[]) =>
  events.filter((e): e is IssuedEvent => e.type === "issued");

// ---- intervention matching (R3 input) ------------------------------------------------

/**
 * Human turns as R3 items. A turn RECEIVE classified as `new_request` starts a request and is not
 * an intervention. Otherwise a turn is matched to the request that was open at that instant when
 * there is exactly one; none or several leaves it unmatched (it goes to the evaluator).
 */
export function interventionItems(
  audit: AuditRecord[],
  events: LogEvent[],
  requests: RequestView[] | undefined,
): InterventionItem[] {
  const newRequestTurns = new Set<string>();
  const createdAt = new Map<string, string>();
  for (const e of events) {
    if (e.type === "receive_class" && e.token === "new_request") {
      newRequestTurns.add(e.turn);
      if (e.request) createdAt.set(e.request, e.at);
    }
  }
  return humanTurnItems(audit).map((i) => {
    if (newRequestTurns.has(i.id)) return { ...i, newRequest: true };
    if (!requests) return i;
    const open = requests.filter((r) => {
      const from = createdAt.get(r.id);
      if (!r.valid || !from || ms(from) > ms(i.at)) return false;
      return !(r.acceptedAt && ms(r.acceptedAt) < ms(i.at));
    });
    return open.length === 1 ? { ...i, request: open[0].id } : i;
  });
}

// ---- the report -------------------------------------------------------------------------

export function computeReport(input: ReportInput): ReportRow[] {
  const { events, audit, requests, telemetry } = input;
  const { supplied, invalid: suppliedInvalid } = validateSupplied(input.supplied);
  const rows: ReportRow[] = [];
  const relevantInputs: Record<string, string[]> = {
    R3: ["l3UserEventsObserved"],
    R7: ["weeklyShare", "meteredUsdMonth"],
    R8: ["baselineCostPerRequestUsd"],
    R9: ["incidents"],
    R11: ["baselineTokensPerTask"],
    R15: ["l3UserEventsObserved"],
    R16: ["crons", "standingTasks"],
  };
  const add = (
    id: string,
    requirement: string,
    value: RowValue,
    evidence: Record<string, unknown>,
    observed: boolean,
  ) => {
    const bad = suppliedInvalid.filter((n) =>
      n === "<whole file>" || relevantInputs[id]?.includes(n)
    );
    rows.push(finishRow({ id, requirement, value, observed, evidence }, bad));
  };

  // R3 first: R2 uses it.
  const auditRuns = audit.filter((r) => r.type === "audit_run");
  const lastRun = auditRuns.at(-1);
  // Malformed transcript lines of ALL runs: the cursor has already skipped them, so a later clean
  // run does not recover them (no independent evidence is accepted that they held nothing).
  let malformedLines = 0;
  for (const r of auditRuns) {
    if (r.type === "audit_run") { for (const s of r.sessions) malformedLines += s.malformed ?? 0; }
  }
  // Coverage is checked against the CURRENT registry (L6), not only the latest run's own
  // `missing`: a session registered after the latest audit has never been read.
  const auditedIds = new Set<string>();
  for (const r of auditRuns) {
    if (r.type === "audit_run") { for (const s of r.sessions) auditedIds.add(s.session); }
  }
  const unauditedRegistered = input.sessions.filter((s) => !auditedIds.has(s.id)).map((s) => s.id);
  const auditCovered = lastRun?.type === "audit_run" && lastRun.missing.length === 0 &&
    lastRun.sessions.length > 0 && malformedLines === 0 && unauditedRegistered.length === 0;
  const coverageComplete = !!auditCovered && supplied.l3UserEventsObserved === true;
  const r3 = r3Interventions(interventionItems(audit, events, requests), { coverageComplete });
  // waiting_human entries count as interventions too (spec 3.2, R3: every entry into waiting_human).
  const whOver = (requests ?? []).filter((r) =>
    r.valid && (r3.perRequest[r.id] ?? 0) + r.state.wh > 1
  ).map((r) => r.id);
  const invalidRequests = (requests ?? []).filter((r) => !r.valid).map((r) => r.id);
  const r3Reasons = [...r3.reasons];
  const cross = crossCheck(events, requests);
  const r3Inconsistent = cross.requestWithoutReceive.length > 0 ||
    cross.receiveWithoutRequest.length > 0;
  let r3Status: Verdict = whOver.length ? "fail" : r3.status;
  if (r3Status === "pass" && r3Inconsistent) {
    // The request set the per-request limit is judged over disagrees with L1's RECEIVE events.
    r3Status = "unknown";
    r3Reasons.push("the task store and the L1 RECEIVE new_request events disagree");
  }
  if (r3Status === "pass" && (requests === undefined || invalidRequests.length > 0)) {
    r3Status = "unknown";
    r3Reasons.push(
      requests === undefined
        ? "the request tasks (waiting_human entries) were not read"
        : `invalid request task(s) unreadable for waiting_human entries: ${
          invalidRequests.join(", ")
        }`,
    );
  }

  // R1, R2
  if (!requests) {
    const why = "the task store (L3) was not read";
    add("R1", "first-request success >= 99%", "unknown", { reason: why, threshold: 0.99 }, false);
    add("R2", "zero-intervention on-time acceptance >= 99%", "unknown", {
      reason: why,
      threshold: 0.99,
    }, false);
  } else {
    const valid = requests.filter((r) => r.valid);
    const invalid = requests.length - valid.length;
    const accepted = valid.filter((r) => r.state.st === "Accepted");
    const first = accepted.filter((r) => r.state.rejections === 0);
    const pending = valid.length - accepted.length;
    const consistent = cross.requestWithoutReceive.length === 0 &&
      cross.receiveWithoutRequest.length === 0;
    const settled = invalid === 0 && pending === 0 && valid.length > 0 && consistent;
    add("R1", "first-request success >= 99%", settled ? first.length / valid.length : "unknown", {
      requests: valid.length,
      accepted: accepted.length,
      acceptedWithoutReRequest: first.length,
      pending,
      invalid,
      discrepancies: consistent ? undefined : cross,
      threshold: 0.99,
      note: settled
        ? undefined
        : "unknown while a request is pending or invalid, none exists, or the store and the L1 " +
          "RECEIVE new_request events disagree",
    }, settled);
    const onTime = accepted.filter((r) =>
      r.acceptedAt !== undefined && ms(r.acceptedAt) <= ms(r.state.due)
    );
    const zero = onTime.filter((r) => (r3.perRequest[r.id] ?? 0) + r.state.wh === 0);
    // Intervention counts are known on their own evidence, not through the aggregate R3 verdict
    // (a fail from one request's wh:2 says nothing about the others): complete audit coverage for
    // the period, no unmatched intervention, and a readable task for every request. Only then is
    // a request without a recorded intervention a request with zero.
    const countsComplete = coverageComplete && r3.unmatched.length === 0;
    const unknownCount = requests.filter((r) => !r.valid || !countsComplete).map((r) => r.id);
    const r2Known = settled && unknownCount.length === 0;
    add(
      "R2",
      "zero-intervention on-time acceptance >= 99%",
      r2Known ? zero.length / valid.length : "unknown",
      {
        requests: valid.length,
        acceptedBeforeDue: onTime.length,
        acceptedBeforeDueWithZeroInterventions: zero.length,
        r3Status,
        auditCovered: !!auditCovered,
        malformedLines,
        unmatchedInterventions: r3.unmatched.length,
        l3UserEventsObserved: supplied.l3UserEventsObserved === true,
        requestsWithUnknownCount: unknownCount,
        discrepancies: consistent ? undefined : cross,
        threshold: 0.99,
        note: r2Known ? undefined : "unknown unless the audit coverage is complete (no missing " +
          "session, no malformed line, user L3 events observed), no intervention is unmatched, " +
          "every request has a known count, no request is pending/invalid, and the store and " +
          "L1 agree",
      },
      r2Known,
    );
  }

  add("R3", "human interventions <= 1 per request, all counted", r3Status, {
    total: r3.total,
    perRequest: r3.perRequest,
    overLimit: r3.overLimit,
    unmatched: r3.unmatched.length,
    waitingHumanOver1: whOver,
    invalidRequests,
    malformedLines,
    reasons: r3Reasons,
    limit: 1,
  }, r3Status !== "unknown");

  add("R4", "unnecessary interventions 0", "unknown", {
    reason: "the precedent lookup (rule store) arrives with child 6",
  }, false);
  add("R5", "rule-ization review after each human decision 100%", "unknown", {
    reason: "gates and RULE_REVIEW arrive with child 6",
  }, false);

  const r6 = r6StallToProgress(events, { now: input.now, ticksObserved: input.ticksObserved });
  add("R6", "stall-to-progress p95 <= 15 min, all <= 60 min", r6.status, {
    n: r6.n,
    p95Ms: r6.p95Ms,
    maxMs: r6.maxMs,
    open: r6.open.length,
    cleared: r6.cleared,
    limitsMs: { p95: 15 * 60_000, max: 60 * 60_000 },
    reasons: r6.reasons,
  }, r6.status !== "unknown");

  // L7 totals
  const tel = telemetry?.observed ? telemetry : undefined;
  let totalCost: number | undefined;
  let totalTokens: number | undefined;
  let unattributed = 0;
  if (tel) {
    const mine = new Set(input.sessions.map((s) => s.telemetryId));
    totalCost = 0;
    totalTokens = 0;
    for (const u of tel.sessions.values()) {
      if (mine.has(u.session)) {
        totalCost += u.costUsd;
        totalTokens += u.tokensTotal;
      } else unattributed++;
    }
    // Telemetry of none of our sessions says nothing about our cost: unknown, not zero.
    if (unattributed === tel.sessions.size) totalCost = totalTokens = undefined;
  }
  // A partial sum is not a total: a session (L6, or one L1 issued actions to) without telemetry,
  // or dropped lines/points, make every telemetry-derived figure unknown. Observation is per
  // metric: a session with token points but no cost points has an UNOBSERVED cost (not USD 0),
  // and the other way round.
  const lackingTelemetry = tel
    ? input.sessions.filter((s) => !tel.sessions.has(s.telemetryId)).map((s) => s.id)
    : [];
  const lackingCost = tel
    ? input.sessions.filter((s) =>
      tel.sessions.has(s.telemetryId) &&
      !tel.sessions.get(s.telemetryId)!.costObserved
    ).map((s) => s.id)
    : [];
  const lackingTokens = tel
    ? input.sessions.filter((s) =>
      tel.sessions.has(s.telemetryId) &&
      !tel.sessions.get(s.telemetryId)!.tokensObserved
    ).map((s) => s.id)
    : [];
  if (lackingCost.length) totalCost = undefined;
  if (lackingTokens.length) totalTokens = undefined;
  const registered = new Set(input.sessions.map((s) => s.id));
  const l1Unregistered = [...new Set(issuedOf(events).map((e) => e.session))].filter((s) =>
    !registered.has(s)
  );
  const telemetryHealth = {
    badLines: tel?.badLines ?? 0,
    droppedPoints: tel?.droppedPoints ?? 0,
    sessionsLackingTelemetry: lackingTelemetry,
    sessionsLackingCost: lackingCost,
    sessionsLackingTokens: lackingTokens,
    l1SessionsNotInRegistry: tel ? l1Unregistered : [],
  };
  const telPartial = !!tel && (telemetryHealth.badLines > 0 || telemetryHealth.droppedPoints > 0 ||
    lackingTelemetry.length > 0 || l1Unregistered.length > 0);
  const partialCost = telPartial ? totalCost : undefined;
  if (telPartial) totalCost = totalTokens = undefined;

  // R7
  const quotaStops = issuedOf(events).filter((e) => e.kind === "STOP" && e.detail === "quota")
    .length;
  const r7: Verdict[] = [
    quotaStops > 0 ? "fail" : issuedOf(events).length === 0 ? "unknown" : "pass",
    supplied.weeklyShare === undefined ? "unknown" : supplied.weeklyShare <= 0.9 ? "pass" : "fail",
    supplied.meteredUsdMonth === undefined
      ? "unknown"
      : supplied.meteredUsdMonth <= 3000
      ? "pass"
      : "fail",
  ];
  add("R7", "weekly <= 90%; unplanned quota stop 0; metered <= USD 3000/month", worst(...r7), {
    quotaStops,
    weeklyShare: supplied.weeklyShare ?? "unknown (L5 usage samples not collected yet)",
    meteredUsdMonth: supplied.meteredUsdMonth ?? "unknown (billing export not supplied)",
    telemetryCostUsd: totalCost ?? "unknown",
    telemetryTokens: totalTokens ?? "unknown",
    telemetryHealth,
    limits: { weeklyShare: 0.9, quotaStops: 0, meteredUsdMonth: 3000 },
    basis: {
      quotaStops: quotaStops > 0 || issuedOf(events).length > 0,
      weeklyShare: supplied.weeklyShare !== undefined,
      meteredUsdMonth: supplied.meteredUsdMonth !== undefined,
      telemetryCostUsd: totalCost !== undefined,
      telemetryTokens: totalTokens !== undefined,
    },
  }, worst(...r7) !== "unknown");

  // R8
  const accepted = (requests ?? []).filter((r) => r.valid && r.state.st === "Accepted").length;
  // An invalid request task may be an accepted one: the denominator is then unknown.
  const invalidForR8 = (requests ?? []).filter((r) => !r.valid).length;
  // The same RECEIVE cross-check as R1/R2: a request without its RECEIVE (or the reverse) makes
  // the accepted-request denominator unreliable.
  const r8Consistent = cross.requestWithoutReceive.length === 0 &&
    cross.receiveWithoutRequest.length === 0;
  const r8Known = totalCost !== undefined && requests !== undefined && accepted > 0 &&
    invalidForR8 === 0 && input.sessions.length > 0 && r8Consistent;
  const perReq = r8Known ? totalCost! / accepted : undefined;
  const base = supplied.baselineCostPerRequestUsd;
  add(
    "R8",
    "cost per accepted request <= baseline",
    perReq === undefined
      ? "unknown"
      : base === undefined
      ? perReq
      : perReq <= base
      ? "pass"
      : "fail",
    {
      costUsdPerAcceptedRequest: perReq ?? "unknown",
      acceptedRequests: requests ? accepted : "unknown",
      telemetrySessionsUnattributed: unattributed,
      telemetryPartial: telPartial ? { partialCostUsd: partialCost, ...telemetryHealth } : false,
      telemetryHealth,
      baselineUsd: base ?? "not supplied",
      invalidRequests: invalidForR8,
      discrepancies: r8Consistent ? undefined : cross,
      note: "cost is every L6 session's L7 cost (supervision, retries, failures included)",
    },
    r8Known,
  );

  add(
    "R9",
    "incidents 0",
    supplied.incidents === undefined ? "unknown" : supplied.incidents === 0 ? "pass" : "fail",
    { incidents: supplied.incidents ?? "not supplied by the evaluator" },
    supplied.incidents !== undefined,
  );

  const r10 = r10NoJudgment(audit, events);
  add("R10", "no judgment outside WORK", r10.status, {
    offTable: r10.offTable,
    auditRan: r10.auditRan,
    auditedSessions: r10.auditedSessions,
    unclassified: r10.unclassified,
    missing: r10.missing,
    judgments: r10.judgments,
    judgmentsWithoutRuleReview: r10.judgmentsWithoutRuleReview,
    misclassifiedReceive: misclassifiedReceives(events),
    malformedLines,
    reasons: r10.reasons,
  }, r10.status !== "unknown");

  const r11Row = r11(input, supplied, totalTokens);
  r11Row.evidence.telemetryHealth = telemetryHealth;
  rows.push(
    finishRow(
      r11Row,
      suppliedInvalid.filter((n) => n === "<whole file>" || relevantInputs.R11.includes(n)),
    ),
  );

  const midday = input.policy?.orchestrator_midday_rollover;
  const orchRollovers =
    issuedOf(events).filter((e) => e.kind === "ROLLOVER" && e.role === "orchestrator").length;
  const r12na = midday === "prohibited" && orchRollovers === 0;
  add("R12", "orchestrator rollover limits", r12na ? "n/a" : "unknown", {
    reason: r12na
      ? "not applicable while orchestrator_midday_rollover is prohibited (spec 3.2, O2)"
      : midday === "prohibited"
      ? "the flag says prohibited but an orchestrator ROLLOVER was issued"
      : midday === "allowed"
      ? "midday rollover is allowed: its limits are not measured in this build"
      : "the lifecycle policy flag (policy.json orchestrator_midday_rollover) was not read",
    orchestratorRolloverActions: orchRollovers,
    policyFlag: midday ?? "not read",
  }, r12na);

  const r13 = r13Rollover(events, input.delays);
  add("R13", "worker rollover only for reason 1/2; no dispatch held back for context", r13.status, {
    rollovers: r13.rollovers.length,
    badRollovers: r13.badRollovers,
    contextDelays: r13.contextDelays.length,
    reasons: r13.reasons,
  }, r13.status !== "unknown");

  const r14 = r14EmptyWakeups(events, { ticksObserved: input.ticksObserved });
  add("R14", "LLM wake-ups with nothing to do = 0", r14.status, {
    notifies: r14.notifies,
    emptyWakeups: r14.emptyWakeups.length,
    unknown: r14.unknown.length,
    reasons: r14.reasons,
  }, r14.status !== "unknown");

  const issued = issuedOf(events);
  const r15 = r15UserInputSeen(
    audit.flatMap((a) =>
      a.type === "human_turn" ? [{ id: a.key, owner: a.session, at: a.at }] : []
    ),
    issued.map((e) => ({ session: e.session, issued_at: e.issued_at, refs: e.refs ?? [] })),
    { coverageComplete },
  );
  // An `other` turn nobody answered is seen but not acted on: never a pass.
  const otherOpen = pendingOther(events);
  const r15Value = worst(r15.status, otherOpen.length ? "unknown" : "pass");
  add("R15", "user input never missed", r15Value, {
    referenced: r15.referenced.length,
    unreferenced: r15.unreferenced,
    pending: r15.pending.length,
    receiveOtherUnresolved: otherOpen.length,
    receiveOtherTurns: otherOpen.map((p) => p.turn),
    malformedLines,
    reasons: r15.reasons,
  }, r15Value !== "unknown");

  const cr = supplied.crons;
  const st = supplied.standingTasks;
  add(
    "R16",
    "no new standing/log/mirror task or cron",
    !cr || !st ? "unknown" : cr.after > cr.before || st.after > st.before ? "fail" : "pass",
    {
      crons: cr ?? "not supplied by the evaluator",
      standingTasks: st ?? "not supplied by the evaluator",
    },
    !!cr && !!st,
  );
  return rows;
}

/** R10(b) input: RECEIVE tokens later corrected to another kind (same turn, a later token). */
function misclassifiedReceives(events: LogEvent[]): number {
  const first = new Map<string, string>();
  let n = 0;
  for (const e of events) {
    if (e.type !== "receive_class") continue;
    const prev = first.get(e.turn);
    if (prev === undefined) first.set(e.turn, e.token);
    else if (prev !== e.token) n++;
  }
  return n;
}

// ---- R11 ------------------------------------------------------------------------------------

const OWNER_STOP_OK = new Set(["epic_done", "gate", "pr_merge"]);
const SYSTEM_STOPS = new Set(["day_end", "away"]);

interface Snap {
  tasks?: { status?: string; open_blockers?: unknown[] }[];
}

function hadCanAction(e: IssuedEvent): boolean | undefined {
  const tasks = (e.input as Snap | null)?.tasks;
  if (!Array.isArray(tasks)) return undefined;
  return tasks.some((t) =>
    (t.status === "InProgress" || t.status === "Blocked" || t.status === "Hooked") &&
    (t.open_blockers?.length ?? 0) === 0
  );
}

interface Cross {
  requestWithoutReceive: string[];
  receiveWithoutRequest: string[];
}

/** Store requests against L1 `receive_class` new_request events: each must have the other. */
function crossCheck(events: LogEvent[], requests: RequestView[] | undefined): Cross {
  const none: Cross = { requestWithoutReceive: [], receiveWithoutRequest: [] };
  if (!requests) return none;
  const recv = events.flatMap((e) =>
    e.type === "receive_class" && e.token === "new_request" ? [e] : []
  );
  const ids = new Set(requests.map((r) => r.id));
  return {
    requestWithoutReceive: requests.filter((r) =>
      !recv.some((e) =>
        e.request === r.id &&
        (!r.createdBy.startsWith("RECEIVE:") || r.createdBy === `RECEIVE:${e.action}`)
      )
    ).map((r) => r.id),
    receiveWithoutRequest: [
      ...new Set(
        recv.filter((e) => !e.request || !ids.has(e.request)).map((e) =>
          e.request ?? `turn:${e.turn}`
        ),
      ),
    ],
  };
}

function r11(input: ReportInput, supplied: Supplied, totalTokens: number | undefined): ReportRow {
  const issued = issuedOf(input.events).filter((e) => e.role === "worker");
  const ends = issued.filter((e) =>
    (e.kind === "WAIT" || e.kind === "STOP") &&
    !(e.kind === "STOP" && SYSTEM_STOPS.has(e.detail ?? ""))
  );
  let canWhileEnd = 0;
  let unobserved = 0;
  for (const e of ends) {
    const can = hadCanAction(e);
    if (can === undefined) unobserved++;
    else if (can) canWhileEnd++;
  }
  const c1: Verdict = canWhileEnd > 0
    ? "fail"
    : ends.length === 0 || unobserved > 0
    ? "unknown"
    : "pass";
  const stops = ends.filter((e) => e.kind === "STOP");
  const badReason = stops.filter((e) => !OWNER_STOP_OK.has(e.detail ?? ""));
  const c4: Verdict = badReason.length > 0 ? "fail" : "unknown";
  // (4) is only decidable for STOP: a WAIT names a wake source, not one of the closed reasons.
  const orch = issuedOf(input.events).filter((e) => e.kind === "DISPATCH" || e.kind === "PLAN");
  const perRequest: Record<string, number> = {};
  for (const e of orch) perRequest[e.request ?? "?"] = (perRequest[e.request ?? "?"] ?? 0) + 1;
  const tasksSeen = new Set(issued.map((e) => e.task).filter((t) => !!t)).size;
  const tokPerTask = totalTokens !== undefined && tasksSeen > 0
    ? totalTokens / tasksSeen
    : undefined;
  const base = supplied.baselineTokensPerTask;
  const c5: Verdict = tokPerTask === undefined || base === undefined
    ? "unknown"
    : tokPerTask <= base
    ? "pass"
    : "fail";
  const parts = { c1, c2: "unknown" as Verdict, c3: "unknown" as Verdict, c4, c5 };
  return {
    id: "R11",
    requirement: "EPIC owner: (1)-(5)",
    value: worst(...Object.values(parts)),
    // (2) and (3) are never observed in this build; only a positive failure is a figure.
    observed: worst(...Object.values(parts)) === "fail",
    evidence: {
      "1_waitOrStopWithCanAction": { value: c1, count: canWhileEnd, unobserved, ends: ends.length },
      "2_epicCompletionByAgent": { value: "unknown", reason: "CLOSE_EPIC arrives with child 8" },
      "3_dispatchActionsPerEpic": {
        value: "unknown",
        reason: "L1 carries no EPIC id yet; counts per request shown",
        perRequest,
        limit: 3,
      },
      "4_stopReasonOutsideAllowed": { value: c4, outside: badReason.map((e) => e.id) },
      "5_tokensPerChildTask": {
        value: c5,
        tokensPerTask: tokPerTask ?? "unknown",
        baseline: base ?? "not supplied",
      },
    },
  };
}

// ---- output -----------------------------------------------------------------------------------

/** A short human table: id, value, requirement. */
export function renderTable(rows: ReportRow[]): string {
  const fmt = (v: RowValue) => typeof v === "number" ? v.toFixed(4).replace(/\.?0+$/, "") : v;
  const w = Math.max(...rows.map((r) => fmt(r.value).length), 5);
  return rows.map((r) => `${r.id.padEnd(4)} ${fmt(r.value).padEnd(w)}  ${r.requirement}`).join(
    "\n",
  );
}
