// The two shared observation checks every report row consumes (the class rule of spec §1: a figure
// computed from inputs that were not fully observed is `unknown`, never a pass or a number).
//
//   coverage()      audit runs vs the L6 registry vs malformed lines vs the supplied L3 flag
//   requestFacts()  per request: state, criteria, due, accepted_at, the RECEIVE cross-check
//
// `computeReport` derives both once and its `add()` withholds a pass or a number from any row that
// declares a need the facts do not meet, so a new row cannot forget a check: `add()` has no default
// for its `needs`.

import type { AuditRecord } from "../audit/audit.ts";
import type { IssuedEvent, LogEvent } from "../log/actions.ts";
import type { RequestView } from "../request/store.ts";
import { isRfc3339, isTestRequest } from "../request/fields.ts";
import type { Rule } from "../rules/store.ts";

// ---- the rule store as a report input ---------------------------------------------------------

/**
 * The rules active at `iso` (the same semantics as `RuleStore.rulesAsOf`, over an already read
 * list: the report is pure). Whatever `excludingAction` wrote is left out, and a rule it retired
 * still counts as active. undefined when the time is not a time.
 */
export function rulesAsOf(
  rules: readonly Rule[],
  iso: string,
  excludingAction?: string,
): Rule[] | undefined {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return undefined;
  return rules.filter((r) => {
    if (excludingAction !== undefined && r.created_by === excludingAction) return false;
    if (Date.parse(r.created_at) > t) return false;
    if (r.superseded_at === undefined) return true;
    if (excludingAction !== undefined && r.superseded_by === excludingAction) return true;
    return Date.parse(r.superseded_at) > t;
  });
}

/**
 * The precedent key (sha256 hex) of the scene a `WORK judge` action was issued for. The issuer
 * records it as `refs: ["key:<sha256>"]` or as `input.key`; absent = unknown.
 */
export function judgeKey(e: IssuedEvent): string | undefined {
  const fromRef = (e.refs ?? []).find((r) => r.startsWith("key:"))?.slice(4);
  const fromInput = (e.input as { key?: unknown } | null)?.key;
  const key = fromRef ?? (typeof fromInput === "string" ? fromInput : undefined);
  return key ? key : undefined;
}

/**
 * R10(b) `hasRule`: did the judgment's scene already have an active rule when it was issued, the
 * rule written by the judgment's own RULE_REVIEW (detail `judge:<id>`) left out. undefined (not
 * known) when the rule store was not readable or the issued event carries no scene key.
 */
export function judgmentHasRule(
  events: readonly LogEvent[],
  rules: readonly Rule[] | undefined,
): (j: IssuedEvent) => boolean | undefined {
  return (j) => {
    const key = judgeKey(j);
    if (rules === undefined || key === undefined) return undefined;
    const own = events.find((e): e is IssuedEvent =>
      e.type === "issued" && e.kind === "RULE_REVIEW" && e.detail === `judge:${j.id}`
    );
    const asOf = rulesAsOf(rules, j.issued_at, own?.id);
    return asOf === undefined ? undefined : asOf.some((r) => r.key === key);
  };
}

export interface Coverage {
  auditRuns: number;
  /** Sum over ALL runs: the cursor has already skipped them, a later clean run does not recover. */
  malformedLines: number;
  /** Registered (L6) sessions no audit run has read. */
  unauditedRegistered: string[];
  /** The last run's own `missing` (transcript not found). */
  lastMissing: string[];
  registryKnown: boolean;
  /** Every L2 transcript of the registry was read, none partially (R10, and the L2 part of R3/R15). */
  auditComplete: boolean;
  /** The user-authored L3 events themselves were supplied (a boolean claim is not accepted). */
  l3Observed: boolean;
  /** auditComplete and l3Observed: the interventions are all counted (R2, R3, R15). */
  coverageComplete: boolean;
  reasons: string[];
}

export function coverage(
  input: { audit: AuditRecord[]; sessions: { id: string }[]; l3Observed?: boolean },
): Coverage {
  const runs = input.audit.filter((r) => r.type === "audit_run");
  const last = runs.at(-1);
  let malformedLines = 0;
  const audited = new Set<string>();
  for (const r of runs) {
    if (r.type !== "audit_run") continue;
    for (const s of r.sessions) {
      malformedLines += s.malformed ?? 0;
      audited.add(s.session);
    }
  }
  const unauditedRegistered = input.sessions.filter((s) => !audited.has(s.id)).map((s) => s.id);
  const lastMissing = last?.type === "audit_run" ? last.missing : [];
  const registryKnown = input.sessions.length > 0;
  const reasons: string[] = [];
  if (!last) reasons.push("no audit run recorded");
  if (!registryKnown) reasons.push("the session registry (L6) is empty or was not read");
  if (lastMissing.length) reasons.push(`transcript not read for: ${lastMissing.join(", ")}`);
  if (last?.type === "audit_run" && last.sessions.length === 0) {
    reasons.push("the last audit run read no session");
  }
  if (malformedLines > 0) reasons.push(`${malformedLines} malformed transcript line(s)`);
  if (unauditedRegistered.length) {
    reasons.push(`registered session(s) never audited: ${unauditedRegistered.join(", ")}`);
  }
  const auditComplete = reasons.length === 0;
  const l3Observed = input.l3Observed === true;
  if (!l3Observed) reasons.push("user-authored L3 events were not supplied");
  return {
    auditRuns: runs.length,
    malformedLines,
    unauditedRegistered,
    lastMissing,
    registryKnown,
    auditComplete,
    l3Observed,
    coverageComplete: auditComplete && l3Observed,
    reasons,
  };
}

export interface Cross {
  requestWithoutReceive: string[];
  receiveWithoutRequest: string[];
}

/** Store requests against L1 `receive_class` new_request events: each must have the other. */
export function crossCheck(events: LogEvent[], requests: RequestView[] | undefined): Cross {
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

export interface RequestFact {
  id: string;
  view: RequestView;
  /** Everything a figure over this request needs is present and well-formed. */
  usable: boolean;
  /** Why not (the view's own problems plus the report-level checks). */
  problems: string[];
  state: string;
  criteria: string;
  due: string;
  dueMs: number;
  acceptedAt: string | undefined;
  acceptedAtMs: number;
  /** The L1 RECEIVE new_request event for this request exists and agrees. */
  receiveOk: boolean;
  /** Usable and marked as a test request (see `isTestRequest`). */
  test: boolean;
}

export interface RequestFacts {
  /** False when the task store (L3) was not read. */
  read: boolean;
  all: RequestFact[];
  /** Ids of valid test-marked requests: in `all`/`usable`, but not in `inScope` (R1/R2/R8). */
  testRequests: string[];
  /** `usable` without the test requests: the denominator of R1/R2/R8. */
  inScope: RequestFact[];
  usable: RequestFact[];
  unusable: { id: string; problems: string[] }[];
  accepted: RequestFact[];
  /** Accepted with no rejection. */
  first: RequestFact[];
  pending: number;
  cross: Cross;
  consistent: boolean;
  /** The store was read, every request is usable and the store agrees with L1's RECEIVE events. */
  observed: boolean;
  /** observed, non-empty and every request accepted (R1/R2 are only defined then). */
  settled: boolean;
}

export function requestFacts(
  requests: RequestView[] | undefined,
  events: LogEvent[],
): RequestFacts {
  const cross = crossCheck(events, requests);
  const consistent = cross.requestWithoutReceive.length === 0 &&
    cross.receiveWithoutRequest.length === 0;
  // `all`, `usable` and `unusable` hold every request (R3's intervention limit and the validity of
  // the store apply to a test request as well). A test request (gate bt-4th: the orchestrator
  // decides it, not the user) is left out only of `inScope`, and so of R1/R2/R8, and only once its
  // fixed fields validated: an invalid request carrying the marker stays unusable evidence.
  const all: RequestFact[] = (requests ?? []).map((view) => {
    const problems = [...view.problems];
    if (!view.valid && problems.length === 0) problems.push("invalid request task");
    const accepted = view.state.st === "Accepted";
    if (!view.state.crit.trim()) problems.push("acceptance criteria missing");
    if (!isRfc3339(view.state.due)) problems.push("due missing or not RFC 3339");
    if (accepted && (view.acceptedAt === undefined || !isRfc3339(view.acceptedAt))) {
      problems.push("accepted but request_accepted_at is missing or malformed");
    }
    return {
      id: view.id,
      view,
      usable: view.valid && problems.length === 0,
      test: view.valid && problems.length === 0 && isTestRequest(view.state.crit),
      problems,
      state: view.state.st,
      criteria: view.state.crit,
      due: view.state.due,
      dueMs: Date.parse(view.state.due),
      acceptedAt: view.acceptedAt,
      acceptedAtMs: view.acceptedAt === undefined ? NaN : Date.parse(view.acceptedAt),
      receiveOk: !cross.requestWithoutReceive.includes(view.id),
    };
  });
  const usable = all.filter((f) => f.usable);
  const testRequests = all.filter((f) => f.test).map((f) => f.id);
  const inScope = usable.filter((f) => !f.test);
  const accepted = inScope.filter((f) => f.state === "Accepted");
  const first = accepted.filter((f) => f.view.state.rejections === 0);
  const pending = inScope.length - accepted.length;
  return {
    read: requests !== undefined,
    all,
    testRequests,
    inScope,
    usable,
    unusable: all.filter((f) => !f.usable).map((f) => ({ id: f.id, problems: f.problems })),
    accepted,
    first,
    pending,
    cross,
    consistent,
    observed: requests !== undefined && usable.length === all.length && consistent,
    settled: requests !== undefined && usable.length === all.length && pending === 0 &&
      inScope.length > 0 && consistent,
  };
}
