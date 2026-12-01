// Pure computations of spec §1 requirements R3, R6, R10, R13, R14, R15 from records. No I/O,
// no clock (callers pass `now`). The rule of §1 applies to every function here: "UNKNOWN or
// unobserved never counts as a pass" -- a function returns "unknown" when the records needed
// to decide are missing, and "fail" only on positive evidence.

import type { DeliveryEvent, IssuedEvent, LogEvent, StallEvent } from "../log/actions.ts";
import type { AuditRecord } from "../audit/audit.ts";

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

export interface R6Result {
  status: Verdict;
  n: number;
  p95Ms?: number;
  maxMs?: number;
  open: { session: string; since: string; ageMs: number }[];
  cleared: number;
  reasons: string[];
}

export function r6StallToProgress(
  events: LogEvent[],
  opts: { now: string; ticksObserved: number },
): R6Result {
  const stalls = events.filter((e): e is StallEvent => e.type === "stall");
  const durations: number[] = [];
  let cleared = 0;
  const openBy = new Map<string, StallEvent>();
  for (const s of stalls) {
    if (s.phase === "open") {
      openBy.set(s.session, s);
    } else {
      openBy.delete(s.session);
      // A stall that ended without a start (the CAN action went away) still lasted until its
      // close event; it counts in p95 and in the 60-minute limit like any other (review 3 #7).
      if (s.resolved === "cleared" || !s.started_at) cleared++;
      durations.push(Math.max(0, ms(s.started_at ?? s.at) - ms(s.since)));
    }
  }
  const open = [...openBy.values()].map((s) => ({
    session: s.session,
    since: s.since,
    ageMs: Math.max(0, ms(opts.now) - ms(s.since)),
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
  return { status, n: durations.length, p95Ms, maxMs, open, cleared, reasons };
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
export interface R10Result {
  status: Verdict;
  offTable: number;
  auditRan: boolean;
  /** Sessions read by the last audit run. */
  auditedSessions: number;
  /** Commands the classifier could not read, summed over all audit runs; any makes (a) unknown. */
  unclassified: number;
  missing: string[];
  judgments: number;
  judgmentsWithRule: number;
  judgmentsWithoutRuleReview: number;
  reasons: string[];
}

export function r10NoJudgment(
  audit: AuditRecord[],
  events: LogEvent[],
  opts: { hasRule?: (judgment: IssuedEvent) => boolean | undefined } = {},
): R10Result {
  const reasons: string[] = [];
  const runs = audit.filter((r) => r.type === "audit_run");
  const offTable = audit.filter((r) => r.type === "offtable").length;
  const last = runs.at(-1);
  const missing = last?.type === "audit_run" ? last.missing : [];
  // Coverage is read from the per-occurrence records (written with the occurrence, so it survives
  // an append that stopped before `audit_run`); a run's own summary figure only adds to it.
  let perOccurrence = 0;
  for (const r of audit) if (r.type === "unclassified") perOccurrence += r.count;
  let fromRuns = 0;
  let malformed = 0;
  for (const r of runs) {
    if (r.type === "audit_run") {
      for (const s of r.sessions) {
        fromRuns += s.unclassified;
        malformed += s.malformed ?? 0;
      }
    }
  }
  const unclassified = Math.max(perOccurrence, fromRuns);
  const audited = last?.type === "audit_run" ? last.sessions.length : 0;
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
  }

  const issued = events.filter((e): e is IssuedEvent => e.type === "issued");
  const judgments = issued.filter((e) => e.kind === "WORK" && e.detail === "judge");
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
    const next = issued
      .filter((e) => e.session === j.session && ms(e.issued_at) > ms(j.issued_at))
      .sort((x, y) => ms(x.issued_at) - ms(y.issued_at))[0];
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
    judgments: judgments.length,
    judgmentsWithRule: withRule,
    judgmentsWithoutRuleReview: noReview,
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

export interface R13Result {
  status: Verdict;
  rollovers: { id: string; session: string; reason: number | undefined }[];
  badRollovers: string[];
  contextDelays: DispatchDelay[];
  reasons: string[];
}

function rolloverReason(e: IssuedEvent): number | undefined {
  const fromInput = (e.input as { predicate?: { reason?: unknown } } | null)?.predicate?.reason;
  const raw = e.detail ?? fromInput;
  const n = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw) : NaN;
  return Number.isInteger(n) ? n : undefined;
}

export function r13Rollover(events: LogEvent[], delays: DispatchDelay[] | undefined): R13Result {
  const rollovers = events
    .filter((e): e is IssuedEvent => e.type === "issued" && e.kind === "ROLLOVER")
    .map((e) => ({ id: e.id, session: e.session, reason: rolloverReason(e) }));
  const reasons: string[] = [];
  const bad = rollovers.filter((r) => r.reason !== undefined && r.reason !== 1 && r.reason !== 2);
  const noReason = rollovers.filter((r) => r.reason === undefined);
  let status: Verdict = "pass";
  if (bad.length) {
    status = "fail";
    reasons.push(`rollover without reason 1 or 2: ${bad.map((r) => r.id).join(", ")}`);
  }
  if (noReason.length) {
    status = worst(status, "unknown");
    reasons.push(`rollover with no recorded predicate: ${noReason.map((r) => r.id).join(", ")}`);
  }
  const contextDelays: DispatchDelay[] = [];
  if (delays === undefined) {
    status = worst(status, "unknown");
    reasons.push("dispatch delays not observed");
  } else {
    for (const d of delays) {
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
  return { status, rollovers, badRollovers: bad.map((r) => r.id), contextDelays, reasons };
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
}

export interface ActionRefs {
  session: string;
  issued_at: string;
  refs: string[];
}

export interface R15Result {
  status: Verdict;
  referenced: string[];
  unreferenced: string[];
  pending: string[];
  reasons: string[];
}

export function r15UserInputSeen(
  inputs: UserInput[],
  actions: ActionRefs[],
  opts: { coverageComplete: boolean },
): R15Result {
  const referenced: string[] = [];
  const unreferenced: string[] = [];
  const pending: string[] = [];
  for (const i of inputs) {
    const next = actions
      .filter((a) => a.session === i.owner && ms(a.issued_at) > ms(i.at))
      .sort((a, b) => ms(a.issued_at) - ms(b.issued_at))[0];
    if (!next) pending.push(i.id);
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
  return { status, referenced, unreferenced, pending, reasons };
}
