// Pure computations of spec §1 requirements R3, R6, R10, R13, R14, R15 from records. No I/O,
// no clock (callers pass `now`). The rule of §1 applies to every function here: "UNKNOWN or
// unobserved never counts as a pass" -- a function returns "unknown" when the records needed
// to decide are missing, and "fail" only on positive evidence.

import type { DeliveryEvent, IssuedEvent, LogEvent, StallEvent } from "../log/actions.ts";
import type { AuditRecord } from "../audit/audit.ts";
import {
  JUDGE_NO_ANSWER,
  nextIssuedExcludingSystem,
  pendingReview,
  REVIEW_SUPERSEDED,
  reviewViolations,
} from "../core/review.ts";
import {
  DISPATCH_WAIT_REASONS,
  WAIT_DISPATCH_UNAVAILABLE,
  WAIT_NO_CAPACITY,
} from "../dispatch/types.ts";
import type { Rule } from "../rules/store.ts";
import { rulesAsOf } from "./facts.ts";

export type Verdict = "pass" | "fail" | "unknown";

const ms = (iso: string) => Date.parse(iso);

/** Combine verdicts: any fail fails; else any unknown is unknown; else pass. */
export function worst(...vs: Verdict[]): Verdict {
  if (vs.includes("fail")) return "fail";
  if (vs.includes("unknown")) return "unknown";
  return "pass";
}

/** Nearest-rank percentile of a numeric list; undefined for an empty list. */
export function percentile(values: number[], p: number): number | undefined {
  if (values.length === 0) return undefined;
  const s = [...values].sort((a, b) => a - b);
  return s[Math.max(0, Math.ceil(p * s.length) - 1)];
}

// ---- R3 ------------------------------------------------------------------------

/**
 * R3 (spec §1): "human interventions <=1 per request, all counted: every human turn in any
 * session's L2 and every user-authored L3 event (gate answer, comment, approval, nudge, proxy
 * operation, legitimate wait), matched to an open request by `baton audit`; unmatched ones go
 * to the evaluator. The turn that `RECEIVE` classifies as `new_request` starts the request and
 * is not an intervention."
 */
export interface InterventionItem {
  id: string;
  source: "human_turn" | "l3_event";
  at: string;
  /** The open request it belongs to; null until matched (child 4). */
  request: string | null;
  /** The turn RECEIVE classified as new_request: starts a request, not an intervention. */
  newRequest?: boolean;
}

export interface R3Result {
  status: Verdict;
  total: number;
  perRequest: Record<string, number>;
  overLimit: string[];
  unmatched: InterventionItem[];
  reasons: string[];
}

export function r3Interventions(
  items: InterventionItem[],
  opts: { coverageComplete: boolean },
): R3Result {
  const counted = items.filter((i) => !i.newRequest);
  const perRequest: Record<string, number> = {};
  const unmatched: InterventionItem[] = [];
  for (const i of counted) {
    if (i.request === null) unmatched.push(i);
    else perRequest[i.request] = (perRequest[i.request] ?? 0) + 1;
  }
  const overLimit = Object.keys(perRequest).filter((r) => perRequest[r] > 1).sort();
  const reasons: string[] = [];
  let status: Verdict = "pass";
  if (overLimit.length) {
    status = "fail";
    reasons.push(`more than 1 intervention: ${overLimit.join(", ")}`);
  } else {
    if (unmatched.length) {
      status = "unknown";
      reasons.push(
        `${unmatched.length} intervention(s) not matched to a request (go to the evaluator)`,
      );
    }
    if (!opts.coverageComplete) {
      status = "unknown";
      reasons.push("not every session's transcript and not every user L3 event was observed");
    }
  }
  return { status, total: counted.length, perRequest, overLimit, unmatched, reasons };
}

/** Intervention items for the human turns of audit records (request mapping is child 4). */
export function humanTurnItems(records: AuditRecord[]): InterventionItem[] {
  const out: InterventionItem[] = [];
  for (const r of records) {
    if (r.type === "human_turn") {
      out.push({ id: r.key, source: "human_turn", at: r.at, request: r.request });
    }
  }
  return out;
}

// ---- R4 ------------------------------------------------------------------------

/**
 * R4 (spec §1): "unnecessary interventions 0; re-confirmation of an adopted equivalent decision 0:
 * gates opened while the precedent lookup (logged in L1 with its key) had a hit". A gate is opened
 * by the ASK action's `gate open <id>` exec; its key is the one the issued ASK carries
 * (`input.ask.key`); its lookup is the `precedent` event of that key that names the ASK (else the
 * latest one for the key before the gate opened).
 *  - the lookup had a hit                                  -> fail
 *  - the lookup missed, but an active rule for the key existed when the gate opened
 *    (re-confirmation of an adopted decision)              -> fail
 *  - the lookup missed and no such rule                    -> pass for that gate
 *  - no lookup event for the gate, or no readable rule store to check the second point -> unknown
 *  - no gate at all: pass only when a lookup was observed (all hits), else unknown.
 */
export interface R4Result {
  status: Verdict;
  gates: number;
  lookups: number;
  hitGates: string[];
  reConfirmed: string[];
  unmatched: string[];
  reasons: string[];
}

export function r4Precedent(
  events: readonly LogEvent[],
  rules: readonly Rule[] | undefined,
): R4Result {
  const issued = new Map<string, IssuedEvent>();
  const lookups = events.filter((e) => e.type === "precedent");
  const opens: { gate: string; ask: string | null; at: string }[] = [];
  const seen = new Set<string>();
  for (const e of events) {
    if (e.type === "issued") issued.set(e.id, e);
    else if (e.type === "exec" && e.ok && e.command.startsWith("gate open ")) {
      const gate = e.command.slice("gate open ".length).trim();
      if (!seen.has(gate)) {
        seen.add(gate);
        opens.push({ gate, ask: e.id, at: e.at });
      }
    }
  }
  const hitGates: string[] = [];
  const reConfirmed: string[] = [];
  const unmatched: string[] = [];
  const reasons: string[] = [];
  for (const o of opens) {
    const ask = o.ask === null ? undefined : issued.get(o.ask);
    const key = (ask?.input as { ask?: { key?: unknown } } | null | undefined)?.ask?.key;
    if (ask?.kind !== "ASK" || typeof key !== "string" || key === "") {
      unmatched.push(o.gate);
      reasons.push(
        `gate ${o.gate}: its ASK action or the precedent key it carries was not recorded`,
      );
      continue;
    }
    const before = lookups.filter((p) => p.key === key && Date.parse(p.at) <= Date.parse(o.at));
    const lookup = before.find((p) => p.action === o.ask) ?? before.at(-1);
    if (!lookup) {
      unmatched.push(o.gate);
      reasons.push(`gate ${o.gate}: no precedent lookup was logged for its key`);
    } else if (lookup.hit) {
      hitGates.push(o.gate);
      reasons.push(`gate ${o.gate} was opened although the precedent lookup had a hit`);
    } else if (rules === undefined) {
      unmatched.push(o.gate);
      reasons.push(
        `gate ${o.gate}: the rule store was not readable, re-confirmation not checkable`,
      );
    } else if (rulesAsOf(rules, o.at)?.some((r) => r.key === key)) {
      reConfirmed.push(o.gate);
      reasons.push(`gate ${o.gate} re-confirms a decision an active rule already holds`);
    }
  }
  let status: Verdict;
  if (hitGates.length || reConfirmed.length) status = "fail";
  else if (unmatched.length) status = "unknown";
  else if (opens.length === 0 && lookups.length === 0) {
    status = "unknown";
    reasons.push("no gate opened and no precedent lookup observed");
  } else status = "pass";
  return {
    status,
    gates: opens.length,
    lookups: lookups.length,
    hitGates,
    reConfirmed,
    unmatched,
    reasons,
  };
}

// ---- R5 ------------------------------------------------------------------------

/**
 * R5 (spec §1): "rule-ization review after each human decision 100%: closed gates and user
 * answers followed by a `RULE_REVIEW` action with a result". The decisions are the ones the
 * pending-review definition (src/core/review.ts) raises for a gate: every `gate_closed` and every
 * answer `receive_ref`, one per gate. One is reviewed when a RULE_REVIEW naming it was reported
 * done with `rule` or `no_rule`.
 *  - reviewed with a result                                -> pass for that decision
 *  - reviewed with another result                          -> fail
 *  - not reviewed and the session issued a later action that is not RECEIVE/STOP/WAIT/RULE_REVIEW
 *    (the review was skipped)                              -> fail
 *  - not reviewed yet and nothing later, or its RULE_REVIEW is issued but not done -> unknown (pending)
 *  - cleared by a RULE_REVIEW that does not name the decision -> unknown (cannot be matched)
 *  - no decision at all                                    -> unknown
 */
export interface R5Result {
  status: Verdict;
  decisions: number;
  reviewed: string[];
  pending: string[];
  skipped: string[];
  badResult: string[];
  unmatched: string[];
  reasons: string[];
}

export const REVIEW_RESULTS: readonly string[] = ["rule", "no_rule"];

/**
 * The events without the day machine's step actions (`RUN baton day ...`, child 7): a step outranks
 * RULE_REVIEW by the specified order (spec 3.2), so one issued while a review is pending is neither
 * "the next action" nor a new ladder decision. The review rule itself is src/core/review.ts.
 */
export function withoutDayRuns(events: readonly LogEvent[]): LogEvent[] {
  return events.filter((e) =>
    !(e.type === "issued" && (e.kind === "RUN" || e.kind === "ROLLOVER") && e.commands.length > 0 &&
      e.commands.every((c) => c.startsWith("baton day ")))
  );
}

export function r5Review(events: readonly LogEvent[]): R5Result {
  const decisions = new Set<string>();
  for (const e of events) {
    if (e.type === "receive_ref" && e.ref_kind === "answer") decisions.add(`gate:${e.target}`);
    else if (e.type === "gate_closed") decisions.add(`gate:${e.gate}`);
  }
  const pendingBy = new Map(pendingReview(events).map((p) => [p.ref, p]));
  const violations = reviewViolations(withoutDayRuns(events));
  const issued = new Map<string, IssuedEvent>();
  const resultOf = new Map<string, string>(); // decision ref -> result of its done RULE_REVIEW
  for (const e of events) {
    if (e.type === "issued") issued.set(e.id, e);
    else if (e.type === "done") {
      const a = issued.get(e.id);
      // (a review the day start handed over was closed `superseded`: it is no review result)
      if (
        a?.kind === "RULE_REVIEW" && a.detail !== undefined && !resultOf.has(a.detail) &&
        e.result !== REVIEW_SUPERSEDED
      ) {
        resultOf.set(a.detail, e.result);
      }
    }
  }
  const out: R5Result = {
    status: "pass",
    decisions: decisions.size,
    reviewed: [],
    pending: [],
    skipped: [],
    badResult: [],
    unmatched: [],
    reasons: [],
  };
  for (const ref of [...decisions].sort()) {
    const result = resultOf.get(ref);
    const p = pendingBy.get(ref);
    // A decision started while the review was pending stays a violation after the review is done.
    if (violations.has(ref)) out.skipped.push(ref);
    else if (result !== undefined) {
      if (REVIEW_RESULTS.includes(result)) out.reviewed.push(ref);
      else out.badResult.push(ref);
    } else if (!p) out.unmatched.push(ref);
    else {
      const next = nextIssuedExcludingSystem(withoutDayRuns(events), p.session, p.since);
      if (!next || next.kind === "RULE_REVIEW") out.pending.push(ref);
      else out.skipped.push(ref);
    }
  }
  if (out.badResult.length) out.reasons.push(`review done without rule/no_rule: ${out.badResult}`);
  if (out.skipped.length) {
    out.reasons.push(`a later action was issued before the review: ${out.skipped}`);
  }
  if (out.pending.length) out.reasons.push(`review not yet done: ${out.pending}`);
  if (out.unmatched.length) {
    out.reasons.push(`cleared by a RULE_REVIEW that names no decision: ${out.unmatched}`);
  }
  if (decisions.size === 0) out.reasons.push("no gate was closed and no answer was received");
  out.status = out.badResult.length || out.skipped.length
    ? "fail"
    : out.pending.length || out.unmatched.length || decisions.size === 0
    ? "unknown"
    : "pass";
  return out;
}

// ---- R6 ------------------------------------------------------------------------

/**
 * R6 (spec §1): "stall-to-progress p95 <=15 min, all <=60 min: from the stall origin (the first
 * L3/L4 instant at which a role has a CAN action and its session is not executing one, computed
 * by `tick` as well as `next`) to the `started_at` of the action that resolves it".
 * Input: the `stall` events of L1. A stall that is still open and older than 60 minutes fails;
 * one that is open and younger is undecided (unknown).
 */
export const R6_P95_LIMIT_MS = 15 * 60_000;
export const R6_MAX_LIMIT_MS = 60 * 60_000;

/**
 * A wait for a human gate the evaluator names (gate bt-2nf: a stall while the orchestrator waits
 * for a human gate is not counted in R6). `end` absent = the gate is still open: it runs to now.
 * A wait for a usage hold is never named here: the user counts it as a failure of usage control.
 */
export interface GateWait {
  gate: string;
  start: string;
  end?: string;
}

/** One stall of R6 with the human-gate waits that overlap it (so a long stall can be read). */
export interface R6Stall {
  session: string;
  since: string;
  /** The `started_at` that resolved it (or the close event); `now` for a stall still open. */
  end: string;
  open: boolean;
  /** end - since. */
  grossMs: number;
  /** The union of the named waits clipped to the stall (overlaps counted once). */
  excludedMs: number;
  /** What R6 charges: grossMs - excludedMs. */
  netMs: number;
  /** The named waits that overlap it, each with its own overlap. */
  gates: { gate: string; overlapMs: number }[];
}

export interface R6Result {
  status: Verdict;
  n: number;
  p95Ms?: number;
  maxMs?: number;
  open: { session: string; since: string; ageMs: number }[];
  /** Every stall counted in n or open, longest net first. */
  stalls: R6Stall[];
  cleared: number;
  /** Stalls resolved before the observation start (`since`): outside it, not measured. */
  outsideObservation: number;
  /**
   * Human-gate waits taken out of the stalls, by name. `excludedMs` is each gate's own overlap
   * with the stalls; `totalExcludedMs` is the union actually subtracted (overlaps counted once).
   */
  excludedHumanGateWaits?: {
    waits: { gate: string; start: string; end: string; excludedMs: number }[];
    totalExcludedMs: number;
  };
  reasons: string[];
}

/** Length of [a, b] minus the union of `waits` clipped to it; and the length of that union. */
function clippedUnionMs(a: number, b: number, waits: { s: number; e: number }[]): number {
  const clipped = waits
    .map((w) => ({ s: Math.max(w.s, a), e: Math.min(w.e, b) }))
    .filter((w) => w.e > w.s)
    .sort((x, y) => x.s - y.s);
  let total = 0;
  let curS = 0;
  let curE = -Infinity;
  for (const w of clipped) {
    if (w.s > curE) {
      if (curE > -Infinity) total += curE - curS;
      curS = w.s;
      curE = w.e;
    } else if (w.e > curE) curE = w.e;
  }
  if (curE > -Infinity) total += curE - curS;
  return total;
}

export function r6StallToProgress(
  events: LogEvent[],
  opts: { now: string; ticksObserved: number; since?: string; gateWaits?: readonly GateWait[] },
): R6Result {
  const sinceMs = opts.since === undefined ? undefined : ms(opts.since);
  const nowMs = ms(opts.now);
  const waits = (opts.gateWaits ?? []).map((w) => ({
    gate: w.gate,
    start: w.start,
    end: w.end ?? opts.now,
    s: ms(w.start),
    e: ms(w.end ?? opts.now),
    excludedMs: 0,
  }));
  let totalExcludedMs = 0;
  // The stall interval [a, b] less the named human-gate waits; the exclusion is recorded.
  const detail: R6Stall[] = [];
  const netOf = (a: number, b: number, who: { session: string; since: string; open: boolean }) => {
    const gates: { gate: string; overlapMs: number }[] = [];
    let cut = 0;
    if (waits.length) {
      for (const w of waits) {
        const o = clippedUnionMs(a, b, [w]);
        w.excludedMs += o;
        if (o > 0) gates.push({ gate: w.gate, overlapMs: o });
      }
      cut = clippedUnionMs(a, b, waits);
      totalExcludedMs += cut;
    }
    const net = Math.max(0, b - a - cut);
    detail.push({
      ...who,
      end: new Date(b).toISOString(),
      grossMs: Math.max(0, b - a),
      excludedMs: cut,
      netMs: net,
      gates,
    });
    return net;
  };
  let outsideObservation = 0;
  const stalls = events.filter((e): e is StallEvent => e.type === "stall");
  const durations: number[] = [];
  let cleared = 0;
  const openBy = new Map<string, StallEvent>();
  // The `since` of each session's last close: the log can hold one close twice (bt-2sh.16), and it
  // is never rewritten, so the repeat is skipped here. An open in between makes it a new stall.
  const closedBy = new Map<string, string>();
  for (const s of stalls) {
    if (s.phase === "open") {
      openBy.set(s.session, s);
      closedBy.delete(s.session);
    } else {
      if (closedBy.get(s.session) === s.since) continue;
      closedBy.set(s.session, s.since);
      openBy.delete(s.session);
      // A stall resolved before the observation start is outside it (no backfill); one that was
      // open at the start and resolves after it stays charged.
      if (sinceMs !== undefined && ms(s.started_at ?? s.at) < sinceMs) {
        outsideObservation++;
        continue;
      }
      // A stall that ended without a start (the CAN action went away) still lasted until its
      // close event; it counts in p95 and in the 60-minute limit like any other (review 3 #7).
      if (s.resolved === "cleared" || !s.started_at) cleared++;
      durations.push(
        netOf(ms(s.since), ms(s.started_at ?? s.at), {
          session: s.session,
          since: s.since,
          open: false,
        }),
      );
    }
  }
  const open = [...openBy.values()].map((s) => ({
    session: s.session,
    since: s.since,
    ageMs: netOf(ms(s.since), nowMs, { session: s.session, since: s.since, open: true }),
  }));
  const p95Ms = percentile(durations, 0.95);
  const maxMs = durations.length ? Math.max(...durations) : undefined;
  const reasons: string[] = [];
  let status: Verdict = "pass";
  const tooOld = open.filter((o) => o.ageMs > R6_MAX_LIMIT_MS);
  if (p95Ms !== undefined && p95Ms > R6_P95_LIMIT_MS) {
    status = "fail";
    reasons.push("p95 above 15 minutes");
  }
  if ((maxMs !== undefined && maxMs > R6_MAX_LIMIT_MS) || tooOld.length) {
    status = "fail";
    reasons.push("a stall above 60 minutes");
  }
  if (status !== "fail") {
    if (open.length) {
      status = "unknown";
      reasons.push(`${open.length} stall(s) not yet resolved`);
    } else if (durations.length === 0 && opts.ticksObserved === 0) {
      status = "unknown";
      reasons.push("no tick observed");
    }
  }
  return {
    status,
    n: durations.length,
    p95Ms,
    maxMs,
    open,
    stalls: detail.sort((x, y) => y.netMs - x.netMs),
    cleared,
    outsideObservation,
    ...(waits.length
      ? {
        excludedHumanGateWaits: {
          waits: waits.map((w) => ({
            gate: w.gate,
            start: w.start,
            end: w.end,
            excludedMs: w.excludedMs,
          })),
          totalExcludedMs,
        },
      }
      : {}),
    reasons,
  };
}

// ---- R10 -----------------------------------------------------------------------

/**
 * R10 (spec §1): "no judgment outside `WORK`: (a) state-changing commands in L2 matching no
 * issued action = 0; (b) fallback-judgment events on a scene type that already has a rule = 0,
 * and every fallback event has a `RULE_REVIEW`."
 * (a) counts the `offtable` records of the audit. It is only a pass when the audit ran and
 * every expected session's transcript was read (`missing` empty).
 * (b) a fallback-judgment event is an issued `WORK` with detail `judge` (spec §3.5 step 3).
 * Whether its scene already had a rule needs the rule store (child 6): `hasRule` returns
 * undefined while that is unknown. Its `RULE_REVIEW` is the next action issued to the same
 * session.
 */
export interface SubagentCoverage {
  session: string;
  /** null: from the start of the session; absent: the run did not read sub-agent files. */
  since?: string | null;
  /** Sub-agent calls before this instant were never read. */
  unreadBefore?: string;
  /** Bytes the last run left unread. */
  pendingBytes?: number;
}

export interface R10Result {
  status: Verdict;
  offTable: number;
  auditRan: boolean;
  /** Sessions read by the last audit run. */
  auditedSessions: number;
  /** Commands the classifier could not read, summed over all audit runs; any makes (a) unknown. */
  unclassified: number;
  missing: string[];
  /** Since when each session of the last audit run has its sub-agent calls audited. */
  subagents: SubagentCoverage[];
  judgments: number;
  judgmentsWithRule: number;
  judgmentsWithoutRuleReview: number;
  /** Records before the observation start (`since`): outside it, not measured. */
  outsideObservation: { offTable: number; judgments: number };
  /**
   * Sessions named as driven by hand (gate bt-9cm A): their off-table and unclassified commands
   * (inside the window) are not counted above and are listed here by name. Undefined when none
   * was named.
   */
  outsideAutomation?: { sessions: string[]; offTable: number; unclassified: number };
  reasons: string[];
}

export function r10NoJudgment(
  audit: AuditRecord[],
  events: LogEvent[],
  opts: {
    hasRule?: (judgment: IssuedEvent) => boolean | undefined;
    since?: string;
    manualSessions?: readonly string[];
  } = {},
): R10Result {
  const reasons: string[] = [];
  const sinceMs = opts.since === undefined ? undefined : ms(opts.since);
  const inWindow = (at: string) => sinceMs === undefined || ms(at) >= sinceMs;
  const manual = new Set(opts.manualSessions ?? []);
  const isManual = (session: string) => manual.has(session);
  const offRecords = audit.filter((r): r is Extract<AuditRecord, { type: "offtable" }> =>
    r.type === "offtable"
  );
  const allOffTable = offRecords.filter((r) => !isManual(r.session));
  const offTable = allOffTable.filter((r) => inWindow(r.at)).length;
  const manualOffTable = offRecords.filter((r) => isManual(r.session) && inWindow(r.at)).length;
  // The last run is the coverage (missing sessions); only the sums over runs are windowed.
  const allRuns = audit.filter((r) => r.type === "audit_run");
  const runs = allRuns.filter((r) => inWindow(r.at));
  const last = allRuns.at(-1);
  const missing = last?.type === "audit_run" ? last.missing : [];
  // Coverage is read from the per-occurrence records (written with the occurrence, so it survives
  // an append that stopped before `audit_run`); a run's own summary figure only adds to it.
  const unclassifiedOf = (manualOnes: boolean) => {
    let perOccurrence = 0;
    for (const r of audit) {
      if (r.type === "unclassified" && inWindow(r.at) && isManual(r.session) === manualOnes) {
        perOccurrence += r.count;
      }
    }
    let fromRuns = 0;
    for (const r of runs) {
      if (r.type === "audit_run") {
        for (const s of r.sessions) {
          if (isManual(s.session) === manualOnes) fromRuns += s.unclassified;
        }
      }
    }
    // A run's summary counts what it read whatever the commands' own times, so with a window only
    // the per-occurrence records (dated by the command) are read.
    return sinceMs === undefined ? Math.max(perOccurrence, fromRuns) : perOccurrence;
  };
  const unclassified = unclassifiedOf(false);
  let malformed = 0;
  for (const r of runs) {
    if (r.type === "audit_run") {
      for (const s of r.sessions) malformed += s.malformed ?? 0;
    }
  }
  const lastSessions = last?.type === "audit_run" ? last.sessions : [];
  const audited = lastSessions.length;
  // What a run did not read stays unread: the latest instant any run recorded counts.
  const unread = new Map<string, string>();
  for (const r of allRuns) {
    if (r.type !== "audit_run") continue;
    for (const s of r.sessions) {
      const at = s.subagents?.unread_before;
      if (at !== undefined && ms(at) > ms(unread.get(s.session) ?? at) - 1) {
        unread.set(s.session, at);
      }
    }
  }
  const subagents: SubagentCoverage[] = lastSessions.map((s) => ({
    session: s.session,
    ...(s.subagents ? { since: s.subagents.since } : {}),
    ...(unread.has(s.session) ? { unreadBefore: unread.get(s.session) } : {}),
    ...(s.subagents?.pending_bytes ? { pendingBytes: s.subagents.pending_bytes } : {}),
  }));
  const own = subagents.filter((s) => !isManual(s.session));
  const notRead = own.filter((s) => s.since === undefined).map((s) => s.session);
  const behind = own.filter((s) => s.pendingBytes).map((s) => s.session);
  const gap = own.filter((s) =>
    s.unreadBefore !== undefined && (sinceMs === undefined || sinceMs < ms(s.unreadBefore))
  );
  let a: Verdict = "pass";
  if (offTable > 0) {
    a = "fail";
    reasons.push(`${offTable} off-table state-changing command(s)`);
  } else if (!last) {
    a = "unknown";
    reasons.push("no audit run recorded");
  } else if (missing.length) {
    a = "unknown";
    reasons.push(`transcript not read for: ${missing.join(", ")}`);
  } else if (audited === 0) {
    a = "unknown";
    reasons.push("the last audit run read no session");
  } else if (unclassified > 0) {
    a = "unknown";
    reasons.push(`${unclassified} command(s) the classifier could not read (unclassified)`);
  } else if (malformed > 0) {
    a = "unknown";
    reasons.push(`${malformed} malformed transcript line(s): a command may have gone unseen`);
  } else if (notRead.length) {
    a = "unknown";
    reasons.push(`sub-agent transcripts not read for: ${notRead.join(", ")}`);
  } else if (behind.length) {
    a = "unknown";
    reasons.push(`sub-agent transcripts not yet read to the end for: ${behind.join(", ")}`);
  } else if (gap.length) {
    a = "unknown";
    reasons.push(
      `sub-agent calls in the window were not audited: ${
        gap.map((s) => `${s.session} before ${s.unreadBefore}`).join(", ")
      }`,
    );
  }

  const issued = events.filter((e): e is IssuedEvent => e.type === "issued");
  // A judge closed without an answer of its set (none_of_these: the scene went to the gate;
  // precedent_hit: a rule settled it; superseded: it went stale) made no judgment: nothing to
  // review and no rule to have missed. An open or answered one is a judgment.
  const closedWith = new Map<string, string>();
  for (const e of events) {
    if (e.type === "done" && !closedWith.has(e.id)) closedWith.set(e.id, e.result);
  }
  const allJudgments = issued.filter((e) =>
    e.kind === "WORK" && e.detail === "judge" &&
    !JUDGE_NO_ANSWER.includes(closedWith.get(e.id) ?? "")
  );
  const judgments = allJudgments.filter((e) => inWindow(e.issued_at));
  let withRule = 0;
  let noReview = 0;
  let b: Verdict = issued.length === 0 ? "unknown" : "pass";
  if (issued.length === 0) reasons.push("no action observed");
  for (const j of judgments) {
    const has = opts.hasRule?.(j);
    if (has === true) withRule++;
    else if (has === undefined) {
      b = worst(b, "unknown");
      reasons.push(`rule existence unknown for judgment ${j.id}`);
    }
    const next = nextIssuedExcludingSystem(withoutDayRuns(events), j.session, j.issued_at);
    if (!next) b = worst(b, "unknown");
    else if (next.kind !== "RULE_REVIEW") noReview++;
  }
  if (withRule || noReview) {
    b = "fail";
    reasons.push(`${withRule} judgment(s) on a scene with a rule, ${noReview} without RULE_REVIEW`);
  }
  return {
    status: worst(a, b),
    offTable,
    auditRan: !!last,
    auditedSessions: audited,
    unclassified,
    missing,
    subagents,
    judgments: judgments.length,
    judgmentsWithRule: withRule,
    judgmentsWithoutRuleReview: noReview,
    outsideObservation: {
      offTable: allOffTable.length - offTable,
      judgments: allJudgments.length - judgments.length,
    },
    ...(manual.size
      ? {
        outsideAutomation: {
          sessions: [...manual].sort(),
          offTable: manualOffTable,
          unclassified: unclassifiedOf(true),
        },
      }
      : {}),
    reasons,
  };
}

// ---- R13 -----------------------------------------------------------------------

/**
 * R13 (spec §1): "worker rollover only for reason 1/2; no dispatch held back for context size:
 * rollovers with their computed predicate; dispatches delayed while a CAN task and capacity
 * existed, with their reason". Rollovers are the issued `ROLLOVER` actions; the reason (1 or 2,
 * spec §3.2) is read from the action's `detail` ("1"/"2") or `input.predicate.reason`.
 * `delays` come from the dispatch records of child 5; undefined = not observed.
 */
export interface DispatchDelay {
  task: string;
  since: string;
  until?: string;
  canAction: boolean | undefined;
  capacity: boolean | undefined;
  /** Why it was held back, e.g. "context_size". */
  reason: string | undefined;
}

/**
 * The dispatch holds recorded in L1: every issued WAIT whose source is one of the reasons dispatch
 * can wait for (`DISPATCH_WAIT_REASONS`). A hold means a dispatchable task existed (`decide`
 * returns no WAIT for an empty queue), so `canAction` is true; `capacity` is false only for
 * `no_capacity` and otherwise not recorded (undefined). `dispatch_unavailable` says nothing about
 * why work was held back: its reason is undefined (unknown), never taken as fine.
 */
export function dispatchDelaysFrom(events: LogEvent[]): DispatchDelay[] {
  const out: DispatchDelay[] = [];
  for (const e of events) {
    if (e.type !== "issued" || e.kind !== "WAIT") continue;
    const source = e.detail;
    if (source === undefined || !DISPATCH_WAIT_REASONS.includes(source)) continue;
    out.push({
      task: e.task ?? e.id,
      since: e.issued_at,
      canAction: source === WAIT_DISPATCH_UNAVAILABLE ? undefined : true,
      capacity: source === WAIT_NO_CAPACITY ? false : undefined,
      reason: source === WAIT_DISPATCH_UNAVAILABLE ? undefined : source,
    });
  }
  return out;
}

export interface R13Result {
  /** Dispatch holds counted per reason (evidence: "with their reason"); empty when not observed. */
  heldBack: Record<string, number>;
  status: Verdict;
  rollovers: { id: string; session: string; reason: number | undefined }[];
  badRollovers: string[];
  /** Rollovers whose recorded predicate does not justify their reason (a fail). */
  unjustifiedRollovers: string[];
  contextDelays: DispatchDelay[];
  reasons: string[];
}

const asInt = (raw: unknown): number | undefined => {
  const n = typeof raw === "number"
    ? raw
    : typeof raw === "string" && raw !== ""
    ? Number(raw)
    : NaN;
  return Number.isInteger(n) ? n : undefined;
};

type Predicate = { reason?: unknown; context?: unknown; open_tasks?: unknown };
const predicateOf = (e: IssuedEvent): Predicate | undefined => {
  const p = (e.input as { predicate?: unknown } | null)?.predicate;
  return typeof p === "object" && p !== null && !Array.isArray(p) ? p as Predicate : undefined;
};

function rolloverReason(e: IssuedEvent): number | undefined {
  return asInt(e.detail ?? predicateOf(e)?.reason);
}

/**
 * Does the recorded predicate justify the reason (spec §3.2)? Reason 2 needs `context` = near
 * (evidence was present and fresh); reason 1 needs `open_tasks` = 0. A predicate that says
 * otherwise is a fail; one that is missing or incomplete is unknown, never a pass.
 */
function justified(e: IssuedEvent, reason: number): "yes" | "no" | "unknown" {
  const p = predicateOf(e);
  if (!p) return "unknown";
  const recorded = asInt(p.reason);
  if (p.reason !== undefined && recorded !== reason) return "no";
  if (reason === 2) {
    if (p.context === undefined) return "unknown";
    return p.context === "near" ? "yes" : "no";
  }
  const open = typeof p.open_tasks === "number" && Number.isInteger(p.open_tasks)
    ? p.open_tasks
    : undefined;
  if (open === undefined) return "unknown";
  return open === 0 ? "yes" : "no";
}

export function r13Rollover(events: LogEvent[], delays: DispatchDelay[] | undefined): R13Result {
  const issuedRollovers = events
    // R13 is about WORKER rollover; an orchestrator ROLLOVER (flag `allowed`, child 7) has no
    // reason 1 / 2 and is measured by the orchestrator rollover row instead.
    .filter((e): e is IssuedEvent =>
      e.type === "issued" && e.kind === "ROLLOVER" && e.role !== "orchestrator"
    );
  const rollovers = issuedRollovers.map((e) => ({
    id: e.id,
    session: e.session,
    reason: rolloverReason(e),
  }));
  const reasons: string[] = [];
  const bad = rollovers.filter((r) => r.reason !== undefined && r.reason !== 1 && r.reason !== 2);
  const noReason = rollovers.filter((r) => r.reason === undefined);
  const unjustified: string[] = [];
  const unproven: string[] = [];
  for (const e of issuedRollovers) {
    const reason = rolloverReason(e);
    if (reason !== 1 && reason !== 2) continue;
    const j = justified(e, reason);
    if (j === "no") unjustified.push(e.id);
    else if (j === "unknown") unproven.push(e.id);
  }
  let status: Verdict = "pass";
  if (bad.length) {
    status = "fail";
    reasons.push(`rollover without reason 1 or 2: ${bad.map((r) => r.id).join(", ")}`);
  }
  if (unjustified.length) {
    status = "fail";
    reasons.push(
      `rollover whose recorded predicate does not justify its reason: ${unjustified.join(", ")}`,
    );
  }
  if (noReason.length) {
    status = worst(status, "unknown");
    reasons.push(`rollover with no recorded reason: ${noReason.map((r) => r.id).join(", ")}`);
  }
  if (unproven.length) {
    status = worst(status, "unknown");
    reasons.push(`rollover with no (or an incomplete) recorded predicate: ${unproven.join(", ")}`);
  }
  const contextDelays: DispatchDelay[] = [];
  const heldBack: Record<string, number> = {};
  if (delays === undefined) {
    status = worst(status, "unknown");
    reasons.push("dispatch delays not observed");
  } else {
    for (const d of delays) {
      if (d.reason !== undefined) heldBack[d.reason] = (heldBack[d.reason] ?? 0) + 1;
      if (d.reason !== undefined && d.reason !== "context_size") {
        // Held back for a known reason other than context size: not what R13 forbids, whatever
        // else was or was not recorded about it.
        continue;
      }
      if (d.reason === undefined || d.canAction === undefined || d.capacity === undefined) {
        status = worst(status, "unknown");
        reasons.push(`delay of ${d.task} has unknown facts`);
      } else if (d.canAction && d.capacity && d.reason === "context_size") {
        contextDelays.push(d);
      }
    }
    if (contextDelays.length) {
      status = "fail";
      reasons.push(`${contextDelays.length} dispatch(es) held back for context size`);
    }
  }
  return {
    heldBack,
    status,
    rollovers,
    badRollovers: bad.map((r) => r.id),
    unjustifiedRollovers: unjustified,
    contextDelays,
    reasons,
  };
}

// ---- R14 -----------------------------------------------------------------------

/**
 * R14 (spec §1): "LLM wake-ups with nothing to do = 0: LLM turns started by a notify or trigger
 * whose first `next` returns `WAIT`, or the same `STOP` it already received, counted only when
 * the L1 input snapshot at the notify and at that first `next` are equal (a change in between
 * is not an empty wake-up)."
 * A notify is a `delivery` event of channel notify with its `input` snapshot; its first `next`
 * is the first action issued to that session at or after `delivered_at`. A notify with no such
 * action yet, or with no snapshot, is unknown, never counted as fine.
 */
export interface R14Result {
  status: Verdict;
  notifies: number;
  emptyWakeups: string[];
  unknown: string[];
  reasons: string[];
}

function stable(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stable).join(",")}]`;
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    return `{${
      Object.keys(o).sort().map((k) => `${JSON.stringify(k)}:${stable(o[k])}`).join(",")
    }}`;
  }
  return JSON.stringify(v) ?? "null";
}

export function r14EmptyWakeups(events: LogEvent[], opts: { ticksObserved: number }): R14Result {
  const issued = events.filter((e): e is IssuedEvent => e.type === "issued");
  const notifies = events.filter(
    (e): e is DeliveryEvent => e.type === "delivery" && e.channel === "notify",
  );
  const empty: string[] = [];
  const unknown: string[] = [];
  for (const n of notifies) {
    const first = issued
      .filter((e) => e.session === n.session && ms(e.issued_at) >= ms(n.delivered_at))
      .sort((a, b) => ms(a.issued_at) - ms(b.issued_at))[0];
    if (!first || n.input === undefined) {
      unknown.push(n.id);
      continue;
    }
    const sameInput = stable(n.input) === stable(first.input);
    if (first.kind === "WAIT" && sameInput) empty.push(n.id);
    else if (first.kind === "STOP" && sameInput) {
      const earlier = issued.some((e) =>
        e.session === n.session && e.kind === "STOP" && e.detail === first.detail &&
        ms(e.issued_at) < ms(n.delivered_at)
      );
      if (earlier) empty.push(n.id);
    }
  }
  const reasons: string[] = [];
  let status: Verdict = "pass";
  if (empty.length) {
    status = "fail";
    reasons.push(`${empty.length} empty wake-up(s)`);
  } else if (unknown.length) {
    status = "unknown";
    reasons.push(`${unknown.length} notify with no first next or no snapshot`);
  } else if (notifies.length === 0 && opts.ticksObserved === 0) {
    status = "unknown";
    reasons.push("no tick observed");
  }
  return { status, notifies: notifies.length, emptyWakeups: empty, unknown, reasons };
}

// ---- R15 -----------------------------------------------------------------------

/**
 * R15 (spec §1): "user input never missed: human turns (L2) and user-authored L3 events with no
 * action referencing them by the owner's next `next`". `owner` is the session whose `next`
 * must reference the item. An action references items through `refs` (ids of turns or events).
 * An item whose owner has issued no action since it arrived is pending (unknown).
 */
export interface UserInput {
  id: string;
  owner: string;
  at: string;
  /**
   * An L3 event is charged to the first action issued for its task after it, so only the owner's
   * actions for that task are candidates (what `next` references it on); a human turn has none and
   * is checked against the owner's very next action.
   */
  task?: string;
  /**
   * The sessions that adopted the owner's work, each with the time it did (`session_adopt`): from
   * then on their actions are the owner's `next` too.
   */
  heirs?: ReadonlyMap<string, string>;
}

export interface ActionRefs {
  session: string;
  issued_at: string;
  refs: string[];
  task?: string;
}

export interface R15Result {
  status: Verdict;
  referenced: string[];
  unreferenced: string[];
  pending: string[];
  /** Inputs no action was issued for whose owner recorded a disposition: not waited on. */
  disposed: string[];
  reasons: string[];
}

export function r15UserInputSeen(
  inputs: UserInput[],
  actions: ActionRefs[],
  opts: { coverageComplete: boolean; disposed?: ReadonlyMap<string, string> },
): R15Result {
  const referenced: string[] = [];
  const unreferenced: string[] = [];
  const pending: string[] = [];
  const disposed: string[] = [];
  for (const i of inputs) {
    const next = actions
      .filter((a) =>
        // (no heir entry: ms("") is NaN, so the comparison is false)
        (a.session === i.owner || ms(a.issued_at) >= ms(i.heirs?.get(a.session) ?? "")) &&
        ms(a.issued_at) > ms(i.at) &&
        (i.task === undefined || a.task === i.task)
      )
      .sort((a, b) => ms(a.issued_at) - ms(b.issued_at))[0];
    // A disposition only ends the wait: an action issued before it without the ref stays a miss;
    // one issued at or after it is not charged to the event.
    const disposedAt = opts.disposed?.get(i.id);
    if (disposedAt !== undefined && (!next || ms(next.issued_at) >= ms(disposedAt))) {
      disposed.push(i.id);
    } else if (!next) pending.push(i.id);
    else if (next.refs.includes(i.id)) referenced.push(i.id);
    else unreferenced.push(i.id);
  }
  const reasons: string[] = [];
  let status: Verdict = "pass";
  if (unreferenced.length) {
    status = "fail";
    reasons.push(`${unreferenced.length} input(s) not referenced by the owner's next action`);
  } else if (pending.length) {
    status = "unknown";
    reasons.push(`${pending.length} input(s) with no action issued since`);
  } else if (!opts.coverageComplete) {
    status = "unknown";
    reasons.push("input coverage incomplete");
  }
  return { status, referenced, unreferenced, pending, disposed, reasons };
}
