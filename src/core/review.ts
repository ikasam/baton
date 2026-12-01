// The ONE definition of the pending-review rule (spec §3.5 step 3, R5, R10b; spec/routing.fsl
// `rr`). A RULE_REVIEW is pending after
//   - a gate answer: a `receive_ref` answer for a gate, or a gate close event, and
//   - a `WORK judge` action reported done,
// until a RULE_REVIEW action for that decision is reported done. While one is pending no new
// ladder decision (ASK, WORK judge) starts; RECEIVE and STOP still issue, and WAIT issues
// nothing, so the "next issued action" a metric looks for skips all three. Pure: no I/O.

import type { IssuedEvent, LogEvent } from "../log/actions.ts";

/**
 * A gate closed: by the user's answer through baton (`source: baton`, the answer token and actor),
 * or outside baton (`source: external`, a `bd close`: the token is `unknown`). One per gate id.
 * `session` is the orchestrator session that issued the gate's ASK (it owns the review).
 */
export interface GateClosedEvent {
  type: "gate_closed";
  gate: string;
  session: string;
  token: string;
  actor: string;
  at: string;
  source: "baton" | "external";
}

/** `gate_closed` is a member of LogEvent (src/log/actions.ts); kept as an alias for callers. */
export type ReviewEvent = LogEvent;

export interface PendingReview {
  /** `gate:<gate id>` or `judge:<WORK action id>`; a RULE_REVIEW names it in its `detail`. */
  ref: string;
  kind: "gate" | "judge";
  session: string;
  /** The time the review became due. */
  since: string;
}

/** Kinds that issue while a review is pending, and that "the next action" skips. */
export const SYSTEM_KINDS: readonly string[] = ["RECEIVE", "STOP", "WAIT"];

/**
 * The decisions awaiting RULE_REVIEW, oldest first. A RULE_REVIEW clears the decision its
 * `detail` names; one without a `detail` clears the oldest pending decision of its session
 * (one decision per role at a time). Only a `done` RULE_REVIEW clears; an issued one does not.
 */
export function pendingReview(events: readonly ReviewEvent[]): PendingReview[] {
  const issuedById = new Map<string, IssuedEvent>();
  const pending: PendingReview[] = [];
  const seen = new Set<string>(); // every ref ever raised: a repeated trigger never re-raises
  const raise = (p: PendingReview) => {
    if (seen.has(p.ref)) return;
    seen.add(p.ref);
    pending.push(p);
  };
  for (const ev of events) {
    if (ev.type === "issued") {
      issuedById.set(ev.id, ev);
    } else if (ev.type === "receive_ref" && ev.ref_kind === "answer") {
      raise({ ref: `gate:${ev.target}`, kind: "gate", session: ev.session, since: ev.at });
    } else if (ev.type === "gate_closed") {
      raise({ ref: `gate:${ev.gate}`, kind: "gate", session: ev.session, since: ev.at });
    } else if (ev.type === "done") {
      const a = issuedById.get(ev.id);
      if (!a) continue;
      if (a.kind === "WORK" && a.detail === "judge") {
        raise({ ref: `judge:${a.id}`, kind: "judge", session: a.session, since: ev.done_at });
      } else if (a.kind === "RULE_REVIEW") {
        let i = a.detail !== undefined ? pending.findIndex((p) => p.ref === a.detail) : -1;
        if (i < 0 && a.detail === undefined) i = pending.findIndex((p) => p.session === a.session);
        if (i >= 0) pending.splice(i, 1);
      }
    }
  }
  return pending;
}

/** True while a decision awaits RULE_REVIEW (for `session`, or any session when omitted). */
export function blocksNewDecision(events: readonly ReviewEvent[], session?: string): boolean {
  return pendingReview(events).some((p) => session === undefined || p.session === session);
}

/**
 * The first action issued to `session` strictly after `after` (ISO time), skipping RECEIVE, STOP
 * and WAIT: those issue while a review is pending, so they are never "the review's turn".
 */
export function nextIssuedExcludingSystem(
  events: readonly ReviewEvent[],
  session: string,
  after: string,
): IssuedEvent | undefined {
  const t = Date.parse(after);
  let best: IssuedEvent | undefined;
  for (const e of events) {
    if (e.type !== "issued" || e.session !== session || SYSTEM_KINDS.includes(e.kind)) continue;
    if (!(Date.parse(e.issued_at) > t)) continue;
    if (!best || Date.parse(e.issued_at) < Date.parse(best.issued_at)) best = e;
  }
  return best;
}
