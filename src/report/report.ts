// `baton report` (spec §1): the values of R1-R16 from the records. The report is not a judge: it
// prints values and the evidence (counts, thresholds) and the independent evaluator decides.
// UNKNOWN or unobserved never counts as a pass: every input that was not observed or not supplied
// makes its row `unknown`. Pure: the CLI reads the files and passes them in.
//
// R3, R6, R10, R13, R14, R15 are computed by src/report/metrics.ts; the rest is here.

import type { AuditRecord } from "../audit/audit.ts";
import { supersededWithoutRun, workerHeldEpics } from "../dispatch/held.ts";
import type { IssuedEvent, LogEvent } from "../log/actions.ts";
import { adopterSince } from "../log/adopt.ts";
import type { RequestView } from "../request/store.ts";
import type { Telemetry } from "../telemetry/otel.ts";
import { pendingOther } from "../request/other.ts";
import type { Rule } from "../rules/store.ts";
import { coverage, judgmentHasRule, requestFacts } from "./facts.ts";
import { type L3Disposition, l3Dispositions } from "./l3_disposition.ts";
import {
  type DispatchDelay,
  type GateWait,
  humanTurnItems,
  type InterventionItem,
  r10NoJudgment,
  r13Rollover,
  r14EmptyWakeups,
  r15UserInputSeen,
  r3Interventions,
  r4Precedent,
  r5Review,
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
}

/**
 * A user-authored L3 event (gate answer, beads comment, approval, proxy operation ...), supplied
 * by the evaluator or a `bd` export through `--l3-events`. R2, R3 and R15 consume the events
 * themselves: a boolean claiming they were observed unlocks nothing.
 */
export interface L3Event {
  id: string;
  at: string;
  kind: string;
  task: string;
  /** The request it belongs to, when the exporter knows it. */
  request?: string;
}

/** Validates the `--l3-events` JSON: an array of well-formed events, else the input is unobserved. */
export function validateL3Events(
  raw: unknown,
): { events: L3Event[] | undefined; invalid: string[] } {
  if (raw === undefined) return { events: undefined, invalid: [] };
  if (!Array.isArray(raw)) return { events: undefined, invalid: ["<not an array>"] };
  const events: L3Event[] = [];
  const invalid: string[] = [];
  const str = (v: unknown): v is string => typeof v === "string" && v.length > 0;
  raw.forEach((e, i) => {
    const o = e as Record<string, unknown> | null;
    const ok = typeof o === "object" && o !== null && !Array.isArray(o) && str(o.id) &&
      str(o.at) && Number.isFinite(Date.parse(o.at as string)) && str(o.kind) && str(o.task) &&
      (o.request === undefined || str(o.request));
    if (!ok) invalid.push(`[${i}]`);
    else if (!events.some((x) => x.id === o.id)) {
      events.push({
        id: o.id as string,
        at: o.at as string,
        kind: o.kind as string,
        task: o.task as string,
        ...(o.request === undefined ? {} : { request: o.request as string }),
      });
    }
  });
  // One unreadable event means the set cannot be called complete.
  return { events: invalid.length ? undefined : events, invalid };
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
  // A boolean cannot stand in for the events: reported, never honored (the CLI rejects it).
  if ("l3UserEventsObserved" in o) invalid.push("l3UserEventsObserved");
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
  /**
   * The decision rule store (`rules.json`) as `RuleStore.list()` read it; undefined when it was
   * not read or is malformed (R4's re-confirmation check and R10(b) are then `unknown`).
   */
  rules?: Rule[];
  /** L7; undefined when no telemetry file was given. */
  telemetry: Telemetry | undefined;
  /** L6: baton session id -> the harness session id telemetry uses. */
  sessions: { id: string; telemetryId: string }[];
  ticksObserved: number;
  delays?: DispatchDelay[];
  /** Raw evaluator input: validated by computeReport (see validateSupplied). */
  supplied: Supplied | unknown;
  /** User-authored L3 events (raw JSON, validated by validateL3Events); undefined = not supplied. */
  l3Events?: unknown;
  /**
   * The start of the observation (RFC 3339 with a zone), named by the evaluator. Human turns and
   * user L3 events strictly before it are outside the observation: not charged to R3, not pending
   * for R15, and listed in the evidence. Undefined = no window (every input counts).
   */
  since?: string;
  /**
   * Sessions the evaluator knows are driven by hand (the pilot orchestrator before cutover; gate
   * bt-9cm A). Their off-table and unclassified commands are not counted in R10 (a) and are listed
   * by name under `outsideAutomation`; the audit still reads them (coverage) and R10 (b) is
   * unchanged. Undefined or empty = every session counts.
   */
  manualSessions?: readonly string[];
  /**
   * Waits for a human gate, named by the evaluator (gate bt-2nf: not counted in R6). The overlap
   * with each stall is subtracted and listed by gate id; a usage-hold wait is never named here and
   * stays counted. Undefined or empty = every stall counts in full.
   */
  gateWaits?: readonly GateWait[];
  /**
   * EPICs the evaluator names as mere bins for tasks: left out of R11 (3) unless a worker ever held
   * them, and listed in its evidence. Undefined or empty = every EPIC counts.
   */
  containerEpics?: readonly string[];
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
  l3Events: L3Event[] = [],
  dispositions: ReadonlyMap<string, L3Disposition> = new Map(),
): InterventionItem[] {
  const newRequestTurns = new Set<string>();
  const createdAt = new Map<string, string>();
  for (const e of events) {
    if (e.type === "receive_class" && e.token === "new_request") {
      newRequestTurns.add(e.turn);
      if (e.request) createdAt.set(e.request, e.at);
    }
  }
  // accept / withdraw history per request, from L1: a withdraw clears `acceptedAt`, so the
  // current value alone would make a withdrawn request look open since RECEIVE (bt-rcq.52).
  const decisions = new Map<string, { at: number; accept: boolean }[]>();
  for (const e of events) {
    if (e.type !== "exec" || !e.ok) continue;
    const m = /^request_decided (\S+) (accept|withdraw)\b/.exec(e.command);
    if (!m) continue;
    const list = decisions.get(m[1]) ?? [];
    list.push({ at: ms(e.at), accept: m[2] === "accept" });
    decisions.set(m[1], list);
  }
  const acceptedBefore = (r: RequestView, at: string): boolean => {
    const history = decisions.get(r.id);
    if (!history) return !!r.acceptedAt && ms(r.acceptedAt) < ms(at);
    const last = history.filter((d) => d.at < ms(at)).sort((a, b) => a.at - b.at).at(-1);
    return last?.accept ?? false;
  };
  const l3Items: InterventionItem[] = l3Events.map((e) => {
    // The exporter's link, else the request the owner recorded for it (`event-disposed`).
    const req = e.request ?? dispositions.get(e.id)?.request ?? undefined;
    return {
      id: e.id,
      source: "l3_event" as const,
      at: e.at,
      // Matched only to a request the store knows (when it was read).
      request: req !== undefined && (!requests || requests.some((r) => r.id === req)) ? req : null,
    };
  });
  return [
    ...humanTurnItems(audit).map((i) => {
      if (newRequestTurns.has(i.id)) return { ...i, newRequest: true };
      if (!requests) return i;
      const open = requests.filter((r) => {
        const from = createdAt.get(r.id);
        if (!r.valid || !from || ms(from) > ms(i.at)) return false;
        return !acceptedBefore(r, i.at);
      });
      return open.length === 1 ? { ...i, request: open[0].id } : i;
    }),
    ...l3Items,
  ];
}

// ---- the report -------------------------------------------------------------------------

export function computeReport(input: ReportInput): ReportRow[] {
  const { events, audit, requests, telemetry } = input;
  const { supplied, invalid: suppliedInvalid } = validateSupplied(input.supplied);
  const rows: ReportRow[] = [];
  const l3 = validateL3Events(input.l3Events);
  // The observation window (gate bt-2f6 A): every input with an event time before `since` is
  // outside it (no backfill), whether or not it matches a request that started earlier. The
  // `new_request` turn stays (RECEIVE references it; it starts the request and is no
  // intervention). Coverage still reads the whole audit; only the inputs charged to R3 and R15 are
  // windowed. Waiting_human entries (request state) carry no time and are never windowed.
  const sinceMs = input.since === undefined ? undefined : ms(input.since);
  if (sinceMs !== undefined && Number.isNaN(sinceMs)) {
    throw new Error("computeReport: since must be an RFC 3339 date-time");
  }
  const dispositions = l3Dispositions(events);
  const allItems = interventionItems(audit, events, requests, l3.events, dispositions);
  const outside = new Set(
    sinceMs === undefined
      ? []
      : allItems.filter((i) => ms(i.at) < sinceMs && !i.newRequest).map((i) => i.id),
  );
  const auditInWindow = audit.filter((a) => a.type !== "human_turn" || !outside.has(a.key));
  const l3InWindow = l3.events?.filter((e) => !outside.has(e.id));
  const excluded = sinceMs === undefined ? undefined : {
    since: input.since,
    humanTurns: audit.flatMap((a) => a.type === "human_turn" && outside.has(a.key) ? [a.key] : []),
    l3Events: (l3.events ?? []).filter((e) => outside.has(e.id)).map((e) => e.id),
  };
  const relevantInputs: Record<string, string[]> = {
    R3: ["l3UserEventsObserved"],
    R7: ["weeklyShare", "meteredUsdMonth"],
    R8: ["baselineCostPerRequestUsd"],
    R9: ["incidents"],
    R11: ["baselineTokensPerTask"],
    R15: ["l3UserEventsObserved"],
    R16: ["crons", "standingTasks"],
  };
  // The two shared observation checks (facts.ts). Every row declares which of them it needs; `add`
  // withholds a pass or a number from a row whose declared need is not met (a fail is a positive
  // observation and stays). `cost` / `tokens` are set once the telemetry totals are known.
  type Need = "audit" | "l3" | "requests" | "cost" | "tokens";
  const cov = coverage({
    audit,
    sessions: input.sessions,
    l3Observed: l3.events !== undefined,
  });
  const rf = requestFacts(requests, events);
  const met: Record<Need, boolean> = {
    audit: cov.auditComplete,
    l3: cov.l3Observed,
    requests: rf.observed,
    cost: false,
    tokens: false,
  };
  const unmetWhy: Record<Need, string> = {
    audit: `audit coverage incomplete: ${
      cov.reasons.filter((r) => !r.startsWith("user-")).join("; ")
    }`,
    l3: l3.invalid.length
      ? `the user-authored L3 events input is unusable: ${l3.invalid.join(", ")}`
      : "user-authored L3 events were not supplied (--l3-events)",
    requests:
      "the request set was not fully observed (unread, an unusable task, or disagrees with L1)",
    cost: "the telemetry cost of every registered session was not observed",
    tokens: "the telemetry tokens of every registered session were not observed",
  };
  const gate = (row: ReportRow, needs: Need[]): ReportRow => {
    const unmet = needs.filter((n) => !met[n]);
    if (unmet.length === 0 || !(row.value === "pass" || typeof row.value === "number")) return row;
    return {
      ...row,
      value: "unknown",
      observed: false,
      evidence: { ...row.evidence, withheld: unmet.map((n) => unmetWhy[n]) },
    };
  };
  const add = (
    id: string,
    requirement: string,
    value: RowValue,
    evidence: Record<string, unknown>,
    observed: boolean,
    needs: Need[],
  ) => {
    const bad = suppliedInvalid.filter((n) =>
      n === "<whole file>" || relevantInputs[id]?.includes(n)
    );
    rows.push(finishRow(gate({ id, requirement, value, observed, evidence }, needs), bad));
  };

  // R3 first: R2 uses it.
  const { malformedLines, coverageComplete } = cov;
  const auditCovered = cov.auditComplete;
  const r3 = r3Interventions(
    interventionItems(auditInWindow, events, requests, l3InWindow, dispositions),
    {
      coverageComplete,
    },
  );
  // waiting_human entries count as interventions too (spec 3.2, R3: every entry into waiting_human).
  const whOver = rf.usable.filter((f) => (r3.perRequest[f.id] ?? 0) + f.view.state.wh > 1)
    .map((f) => f.id);
  const invalidRequests = rf.unusable.map((u) => u.id);
  const r3Reasons = [...r3.reasons];
  const cross = rf.cross;
  const r3Inconsistent = !rf.consistent;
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
    add("R1", "first-request success >= 99%", "unknown", { reason: why, threshold: 0.99 }, false, [
      "requests",
    ]);
    add(
      "R2",
      "zero-intervention on-time acceptance >= 99%",
      "unknown",
      {
        reason: why,
        threshold: 0.99,
      },
      false,
      ["requests", "audit", "l3"],
    );
  } else {
    const valid = rf.inScope;
    const invalid = rf.unusable.length;
    const accepted = rf.accepted;
    const first = rf.first;
    const pending = rf.pending;
    const consistent = rf.consistent;
    const settled = rf.settled;
    add(
      "R1",
      "first-request success >= 99%",
      settled ? first.length / valid.length : "unknown",
      {
        requests: valid.length,
        accepted: accepted.length,
        acceptedWithoutReRequest: first.length,
        pending,
        invalid,
        unusable: rf.unusable.length ? rf.unusable : undefined,
        discrepancies: consistent ? undefined : cross,
        testRequestsExcluded: rf.testRequests.length ? rf.testRequests : undefined,
        threshold: 0.99,
        note: settled
          ? undefined
          : "unknown while a request is pending or invalid, none exists, or the store and the L1 " +
            "RECEIVE new_request events disagree",
      },
      settled,
      ["requests"],
    );
    // `accepted` holds only requests with a valid acceptance timestamp (requestFacts): a missing or
    // malformed one is unusable, never a late acceptance.
    const onTime = accepted.filter((f) => f.acceptedAtMs <= f.dueMs);
    const zero = onTime.filter((f) => (r3.perRequest[f.id] ?? 0) + f.view.state.wh === 0);
    // Intervention counts are known on their own evidence, not through the aggregate R3 verdict
    // (a fail from one request's wh:2 says nothing about the others): complete audit coverage for
    // the period, no unmatched intervention, and a readable task for every request. Only then is
    // a request without a recorded intervention a request with zero.
    const countsComplete = coverageComplete && r3.unmatched.length === 0;
    const unknownCount = rf.all.filter((f) => !f.test && (!f.usable || !countsComplete)).map((f) =>
      f.id
    );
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
        unusableRequests: rf.unusable.length ? rf.unusable : undefined,
        unmatchedInterventions: r3.unmatched.length,
        ...(excluded ? { outsideObservation: excluded } : {}),
        l3UserEventsObserved: l3.events !== undefined,
        l3Events: l3.events?.length,
        requestsWithUnknownCount: unknownCount,
        discrepancies: consistent ? undefined : cross,
        threshold: 0.99,
        note: r2Known ? undefined : "unknown unless the audit coverage is complete (no missing " +
          "session, no malformed line, user L3 events observed), no intervention is unmatched, " +
          "every request has a known count, no request is pending/invalid, and the store and " +
          "L1 agree",
      },
      r2Known,
      ["requests", "audit", "l3"],
    );
  }

  add(
    "R3",
    "human interventions <= 1 per request, all counted",
    r3Status,
    {
      total: r3.total,
      perRequest: r3.perRequest,
      overLimit: r3.overLimit,
      unmatched: r3.unmatched.length,
      unmatchedIds: r3.unmatched.map((u) => u.id),
      l3Events: l3.events?.length,
      ...(excluded ? { outsideObservation: excluded } : {}),
      waitingHumanOver1: whOver,
      invalidRequests,
      malformedLines,
      reasons: r3Reasons,
      limit: 1,
    },
    r3Status !== "unknown",
    ["audit", "l3", "requests"],
  );

  const r4 = r4Precedent(events, input.rules);
  add(
    "R4",
    "unnecessary interventions 0; no re-confirmation of an adopted decision",
    r4.status,
    {
      gates: r4.gates,
      precedentLookups: r4.lookups,
      gatesOpenedOnAHit: r4.hitGates,
      reConfirmedGates: r4.reConfirmed,
      gatesWithoutLookup: r4.unmatched,
      ruleStoreRead: input.rules !== undefined,
      reasons: r4.reasons,
      note: "the part of R4 about interventions that were not gates is the evaluator's",
    },
    r4.status !== "unknown",
    [],
  );
  const r5 = r5Review(events);
  add(
    "R5",
    "rule-ization review after each human decision 100%",
    r5.status,
    {
      decisions: r5.decisions,
      reviewed: r5.reviewed,
      pending: r5.pending,
      skippedReview: r5.skipped,
      reviewWithoutResult: r5.badResult,
      unmatched: r5.unmatched,
      reasons: r5.reasons,
    },
    r5.status !== "unknown",
    [],
  );

  const r6 = r6StallToProgress(events, {
    now: input.now,
    ticksObserved: input.ticksObserved,
    since: input.since,
    gateWaits: input.gateWaits,
  });
  add(
    "R6",
    "stall-to-progress p95 <= 15 min, all <= 60 min",
    r6.status,
    {
      n: r6.n,
      p95Ms: r6.p95Ms,
      maxMs: r6.maxMs,
      open: r6.open.length,
      stalls: r6.stalls,
      cleared: r6.cleared,
      ...(input.since !== undefined
        ? { outsideObservation: { since: input.since, stalls: r6.outsideObservation } }
        : {}),
      ...(r6.excludedHumanGateWaits ? { excludedHumanGateWaits: r6.excludedHumanGateWaits } : {}),
      limitsMs: { p95: 15 * 60_000, max: 60 * 60_000 },
      reasons: r6.reasons,
    },
    r6.status !== "unknown",
    [],
  );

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
  met.cost = totalCost !== undefined;
  met.tokens = totalTokens !== undefined;

  // R7
  const quotaStops = issuedOf(events).filter((e) => e.kind === "STOP" && e.detail === "quota")
    .length;
  // L5: the usage records of `next` and `tick`. The weekly share is the evaluator's figure when
  // supplied, else the highest week share any sample saw (the worst case of the period); a period
  // whose samples are all `unknown` stays unknown, and the evidence says how many and why.
  // Only the last 7 days count: the weekly share is a rolling figure, and an old peak must not
  // hold the row at `fail` for ever.
  const windowStart = Date.parse(input.now) - 7 * 24 * 3600_000;
  const usageSamples = events.filter((e): e is Extract<LogEvent, { type: "usage" }> =>
    e.type === "usage" && Date.parse(e.at) >= windowStart
  );
  // A reason carries minutes or an error text; count by kind so the breakdown stays short.
  const reasonKind = (r: string | undefined): string =>
    !r
      ? "unknown"
      : r.startsWith("usage reading is stale")
      ? "stale"
      : r.startsWith("no usage")
      ? "no usage.json"
      : r.startsWith("usage.json unreadable")
      ? "unreadable"
      : r.startsWith("usage.json")
      ? "invalid"
      : "other";
  const knownSamples = usageSamples.filter((e) => e.known && typeof e.week_share === "number");
  // A reduction, not `Math.max(...samples)`: every `next` adds a sample, and spreading a long list
  // into the call overflows the engine's argument limit and would abort the whole report.
  const sampledWeek = knownSamples.length
    ? knownSamples.reduce((m, e) => Math.max(m, e.week_share as number), 0)
    : undefined;
  const weeklyShare = supplied.weeklyShare ?? sampledWeek;
  const unknownReasons: Record<string, number> = {};
  for (const e of usageSamples) {
    if (!e.known) {
      const k = reasonKind(e.reason);
      unknownReasons[k] = (unknownReasons[k] ?? 0) + 1;
    }
  }
  const l5Basis = {
    samples: usageSamples.length,
    known: knownSamples.length,
    unknown: usageSamples.length - knownSamples.length,
    unknownReasons,
    windowDays: 7,
    // coverage: the first and last known sample, so a reader sees how much of the period was seen
    firstKnownAt: knownSamples[0]?.at ?? "none",
    lastKnownAt: knownSamples.at(-1)?.at ?? "none",
    maxWeekShare: sampledWeek ?? "none",
    latest: usageSamples.at(-1) ?? "none",
  };
  const r7: Verdict[] = [
    quotaStops > 0 ? "fail" : issuedOf(events).length === 0 ? "unknown" : "pass",
    weeklyShare === undefined ? "unknown" : weeklyShare <= 0.9 ? "pass" : "fail",
    supplied.meteredUsdMonth === undefined
      ? "unknown"
      : supplied.meteredUsdMonth <= 3000
      ? "pass"
      : "fail",
  ];
  add(
    "R7",
    "weekly <= 90%; unplanned quota stop 0; metered <= USD 3000/month",
    worst(...r7),
    {
      quotaStops,
      weeklyShare: weeklyShare ??
        (usageSamples.length
          ? "unknown (every L5 sample was unknown, see l5.unknownReasons)"
          : "unknown (no L5 usage sample was recorded)"),
      l5: l5Basis,
      meteredUsdMonth: supplied.meteredUsdMonth ?? "unknown (billing export not supplied)",
      telemetryCostUsd: totalCost ?? "unknown",
      telemetryTokens: totalTokens ?? "unknown",
      telemetryHealth,
      limits: { weeklyShare: 0.9, quotaStops: 0, meteredUsdMonth: 3000 },
      basis: {
        quotaStops: quotaStops > 0 || issuedOf(events).length > 0,
        weeklyShare: weeklyShare !== undefined,
        meteredUsdMonth: supplied.meteredUsdMonth !== undefined,
        telemetryCostUsd: totalCost !== undefined,
        telemetryTokens: totalTokens !== undefined,
      },
    },
    worst(...r7) !== "unknown",
    [],
  );

  // R8
  const accepted = rf.accepted.length;
  // An unusable request task may be an accepted one: the denominator is then unknown.
  const invalidForR8 = rf.unusable.length;
  // The same RECEIVE cross-check as R1/R2: a request without its RECEIVE (or the reverse) makes
  // the accepted-request denominator unreliable.
  const r8Consistent = rf.consistent;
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
    ["requests", "cost"],
  );

  add(
    "R9",
    "incidents 0",
    supplied.incidents === undefined ? "unknown" : supplied.incidents === 0 ? "pass" : "fail",
    { incidents: supplied.incidents ?? "not supplied by the evaluator" },
    supplied.incidents !== undefined,
    [],
  );

  // R10: a positively observed off-table command is a fail whatever the coverage; a pass needs
  // every registered session audited (the `audit` need), else it is withheld as unknown.
  const r10 = r10NoJudgment(audit, events, {
    hasRule: judgmentHasRule(events, input.rules),
    since: input.since,
    manualSessions: input.manualSessions,
  });
  add(
    "R10",
    "no judgment outside WORK",
    r10.status,
    {
      coverage: {
        auditRuns: cov.auditRuns,
        unauditedRegistered: cov.unauditedRegistered,
        registryKnown: cov.registryKnown,
        // sessions an L1 action names that L6 does not hold (one that predates registration at
        // `next`, bt-rcq.29): visible here, never a silent gap
        sessionsInL1NotInL6: l1Unregistered,
      },
      offTable: r10.offTable,
      auditRan: r10.auditRan,
      auditedSessions: r10.auditedSessions,
      unclassified: r10.unclassified,
      missing: r10.missing,
      subagents: r10.subagents,
      judgments: r10.judgments,
      judgmentsWithRule: r10.judgmentsWithRule,
      judgmentsWithoutRuleReview: r10.judgmentsWithoutRuleReview,
      ...(input.since !== undefined
        ? { outsideObservation: { since: input.since, ...r10.outsideObservation } }
        : {}),
      ...(r10.outsideAutomation ? { outsideAutomation: r10.outsideAutomation } : {}),
      ruleStoreRead: input.rules !== undefined,
      misclassifiedReceive: misclassifiedReceives(events),
      malformedLines,
      reasons: r10.reasons,
    },
    r10.status !== "unknown",
    ["audit"],
  );

  const r11Row = r11(input, supplied, totalTokens);
  r11Row.evidence.telemetryHealth = telemetryHealth;
  rows.push(
    finishRow(
      gate(r11Row, ["tokens"]),
      suppliedInvalid.filter((n) => n === "<whole file>" || relevantInputs.R11.includes(n)),
    ),
  );

  const midday = input.policy?.orchestrator_midday_rollover;
  const orchRollovers =
    issuedOf(events).filter((e) => e.kind === "ROLLOVER" && e.role === "orchestrator").length;
  const r12na = midday === "prohibited" && orchRollovers === 0;
  add(
    "R12",
    "orchestrator rollover limits",
    r12na ? "n/a" : "unknown",
    {
      reason: r12na
        ? "not applicable while orchestrator_midday_rollover is prohibited (spec 3.2, O2)"
        : midday === "prohibited"
        ? "the flag says prohibited but an orchestrator ROLLOVER was issued"
        : midday === "allowed"
        ? "midday rollover is allowed: its limits are not measured in this build"
        : "the lifecycle policy flag (policy.json orchestrator_midday_rollover) was not read",
      orchestratorRolloverActions: orchRollovers,
      policyFlag: midday ?? "not read",
    },
    r12na,
    [],
  );

  const r13 = r13Rollover(events, input.delays);
  add(
    "R13",
    "worker rollover only for reason 1/2; no dispatch held back for context",
    r13.status,
    {
      rollovers: r13.rollovers.length,
      badRollovers: r13.badRollovers,
      unjustifiedRollovers: r13.unjustifiedRollovers,
      contextDelays: r13.contextDelays.length,
      heldBack: r13.heldBack,
      reasons: r13.reasons,
    },
    r13.status !== "unknown",
    [],
  );

  const r14 = r14EmptyWakeups(events, { ticksObserved: input.ticksObserved });
  add(
    "R14",
    "LLM wake-ups with nothing to do = 0",
    r14.status,
    {
      notifies: r14.notifies,
      emptyWakeups: r14.emptyWakeups.length,
      unknown: r14.unknown.length,
      reasons: r14.reasons,
    },
    r14.status !== "unknown",
    [],
  );

  const issued = issuedOf(events);
  const r15 = r15UserInputSeen(
    [
      ...auditInWindow.flatMap((a) =>
        a.type === "human_turn"
          ? [{ id: a.key, owner: a.session, at: a.at, heirs: adopterSince(events, a.session) }]
          : []
      ),
      // An L3 event's owner is the session of the first action issued for its task (or request)
      // after it; with none yet, the event is pending.
      ...(l3InWindow ?? []).map((e) => {
        const next = issued
          .filter((a) =>
            ms(a.issued_at) > ms(e.at) &&
            (a.task === e.task || (e.request !== undefined && a.request === e.request))
          )
          .sort((a, b) => ms(a.issued_at) - ms(b.issued_at))[0];
        // `next` lists an event on the first action issued for its task, so that action is the one
        // checked (a request match with another task id has no such rule: the owner's next one).
        return {
          id: e.id,
          owner: next?.session ?? "",
          at: e.at,
          ...(next && next.task === e.task ? { task: e.task } : {}),
        };
      }),
    ],
    issued.map((e) => ({
      session: e.session,
      issued_at: e.issued_at,
      refs: e.refs ?? [],
      task: e.task,
    })),
    // A disposition ends the wait for an event no action was issued for; it never hides a miss.
    { coverageComplete, disposed: new Map([...dispositions].map(([k, d]) => [k, d.at])) },
  );
  // An `other` turn nobody answered is seen but not acted on: never a pass.
  const otherOpen = pendingOther(events).filter((p) => !outside.has(p.turn));
  const r15Value = worst(r15.status, otherOpen.length ? "unknown" : "pass");
  add(
    "R15",
    "user input never missed",
    r15Value,
    {
      referenced: r15.referenced.length,
      unreferenced: r15.unreferenced,
      pending: r15.pending.length,
      disposedEvents: r15.disposed.map((id) => ({
        id,
        request: dispositions.get(id)?.request ?? "none",
      })),
      receiveOtherUnresolved: otherOpen.length,
      receiveOtherTurns: otherOpen.map((p) => p.turn),
      ...(excluded ? { outsideObservation: excluded } : {}),
      malformedLines,
      reasons: r15.reasons,
    },
    r15Value !== "unknown",
    ["audit", "l3"],
  );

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
    [],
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
  tasks?: {
    id?: string;
    status?: string;
    open_blockers?: unknown[];
    type?: string;
    epic_action?: string;
  }[];
}

/**
 * Did the owner have a CAN action when it was told to end its turn? From the input snapshot of the
 * WAIT/STOP: a started task is one, except a started EPIC, whose action is only a PLAN or a
 * CLOSE_EPIC due (`epic_action`); an EPIC whose action was `unknown` (its children could not be read)
 * or not recorded makes the answer unobserved unless another task is a CAN action.
 */
function hadCanAction(e: IssuedEvent): boolean | undefined {
  const tasks = (e.input as Snap | null)?.tasks;
  if (!Array.isArray(tasks)) return undefined;
  let unobserved = false;
  for (const t of tasks) {
    if ((t.open_blockers?.length ?? 0) !== 0) continue;
    if (t.type === "epic" && t.status === "InProgress") {
      if (t.epic_action === "plan" || t.epic_action === "close" || t.epic_action === "take") {
        return true;
      }
      if (t.epic_action !== "none") unobserved = true;
      continue;
    }
    if (t.status === "InProgress" || t.status === "Blocked" || t.status === "Hooked") return true;
  }
  return unobserved ? undefined : false;
}

/**
 * The (2) and (3) parts of R11 (epic completion, task-creation actions per EPIC), from L1. (3) is
 * over each EPIC's whole life (`--since` never windows it). An EPIC is left out only when the
 * evaluator names it in `containerEpics` and no worker ever held it (goal sk-w6pc is about an EPIC
 * given to a worker).
 */
function r11EpicParts(events: LogEvent[], containerEpics: readonly string[]) {
  const issued = issuedOf(events);
  const byId = new Map(issued.map((e) => [e.id, e]));
  const superseded = supersededWithoutRun(events);
  // (2) an EPIC is closed only by `baton epic close`, run under an issued CLOSE_EPIC action for it
  const closes = events.filter((e) =>
    e.type === "exec" && e.ok && /^epic close \S+$/.test(e.command)
  )
    .map((e) => e as Extract<LogEvent, { type: "exec" }>);
  const under = closes.filter((e) => {
    const a = e.id ? byId.get(e.id) : undefined;
    return a?.kind === "CLOSE_EPIC" && `epic close ${a.task}` === e.command;
  });
  const outside = closes.filter((e) => !under.includes(e)).map((e) => e.command);
  // an agent's `done` of a WORK whose snapshot says the task is an EPIC: judged by the agent
  const byAgent = events.flatMap((e) => {
    const m = e.type === "exec" && e.ok ? /^close (\S+)$/.exec(e.command) : null;
    const a = m && e.type === "exec" && e.id ? byId.get(e.id) : undefined;
    const epic = a?.kind === "WORK" &&
      ((a.input as Snap | null)?.tasks ?? []).some((t) => t.id === m![1] && t.type === "epic");
    return epic ? [m![0]] : [];
  });
  const c2: Verdict = outside.length + byAgent.length > 0
    ? "fail"
    : under.length > 0
    ? "pass"
    : "unknown";
  // (3) dispatch and PLAN actions per EPIC (an action closed `superseded` never ran)
  const perEpic: Record<string, number> = {};
  const unrecorded: string[] = [];
  let noEpic = 0;
  for (const e of issued) {
    if ((e.kind !== "DISPATCH" && e.kind !== "PLAN") || superseded.has(e.id)) continue;
    const epic = (e.input as { epic?: unknown } | null)?.epic;
    if (typeof epic === "string" && epic) perEpic[epic] = (perEpic[epic] ?? 0) + 1;
    else if (epic === null) noEpic++;
    else unrecorded.push(e.id);
  }
  const held = workerHeldEpics(events);
  const leftOut: { epic: string; count: number; reason: string }[] = [];
  const namedButHeld: string[] = [];
  for (const epic of new Set(containerEpics)) {
    if (held.has(epic)) {
      namedButHeld.push(epic);
      continue;
    }
    leftOut.push({
      epic,
      count: perEpic[epic] ?? 0,
      reason: "named with --container-epic and never held by a worker",
    });
    delete perEpic[epic];
  }
  const over = Object.entries(perEpic).filter(([, n]) => n > 3).map(([k]) => k);
  const c3: Verdict = over.length > 0
    ? "fail"
    : unrecorded.length > 0 || Object.keys(perEpic).length === 0
    ? "unknown"
    : "pass";
  return {
    c2,
    under: under.length,
    outside,
    byAgent,
    c3,
    perEpic,
    over,
    unrecorded,
    noEpic,
    leftOut,
    namedButHeld,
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
  const ep = r11EpicParts(input.events, input.containerEpics ?? []);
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
  const parts = { c1, c2: ep.c2, c3: ep.c3, c4, c5 };
  return {
    id: "R11",
    requirement: "EPIC owner: (1)-(5)",
    value: worst(...Object.values(parts)),
    // (4) is only ever a positive failure, so the row as a whole is only a figure when it fails.
    observed: worst(...Object.values(parts)) === "fail",
    evidence: {
      "1_waitOrStopWithCanAction": { value: c1, count: canWhileEnd, unobserved, ends: ends.length },
      "2_epicCompletionByAgent": {
        value: ep.c2,
        closedByCloseEpic: ep.under,
        closedOutsideCloseEpic: ep.outside,
        doneByAgent: ep.byAgent,
        ...(ep.c2 === "unknown" ? { reason: "no EPIC completion was observed" } : {}),
      },
      "3_dispatchActionsPerEpic": {
        value: ep.c3,
        perEpic: ep.perEpic,
        over: ep.over,
        withoutEpicRecorded: ep.unrecorded,
        withNoEpic: ep.noEpic,
        limit: 3,
        period: "each EPIC's whole life (--since does not apply)",
        ...(ep.leftOut.length ? { leftOutContainerEpics: ep.leftOut } : {}),
        ...(ep.namedButHeld.length
          ? { namedContainerButCountedAsWorkerHeld: ep.namedButHeld }
          : {}),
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
