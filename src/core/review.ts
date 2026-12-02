// The ONE definition of the pending-review rule (spec §3.5 step 3, R5, R10b; spec/routing.fsl
// `rr`). A RULE_REVIEW is pending after
//   - a gate answer: a `receive_ref` answer for a gate, or a gate close event, and
//   - a `WORK judge` action reported done,
// until a RULE_REVIEW action for that decision is reported done. While one is pending no new
// ladder decision (ASK, WORK judge) starts; RECEIVE and STOP still issue, and WAIT issues
// nothing, so the "next issued action" a metric looks for skips all three. Pure: no I/O.

import type { IssuedEvent, LogEvent } from "../log/actions.ts";
import { adoptedSessions, adopterSince } from "../log/adopt.ts";

/**
 * A RULE_REVIEW closed with this result made no review (the day start's S8 closes a predecessor's
 * open one when it hands the work over): it clears nothing, and it is not the review's result.
 */
export const REVIEW_SUPERSEDED = "superseded";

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

/**
 * The results a `WORK judge` is closed with that are NOT an answer of its closed set, so they make
 * no judgment and raise no review: the LLM named none of the answers (the scene goes to the gate,
 * whose answer raises its own review), a rule settled the scene while the judge was open
 * (`precedent_hit`), or the action went stale (`superseded`). No scene may use them as answers.
 */
export const JUDGE_NO_ANSWER: readonly string[] = ["none_of_these", "superseded", "precedent_hit"];

/** Kinds that issue while a review is pending, and that "the next action" skips. */
export const SYSTEM_KINDS: readonly string[] = ["RECEIVE", "STOP", "WAIT"];

/**
 * The decisions awaiting RULE_REVIEW, oldest first. A RULE_REVIEW clears the decision its
 * `detail` names; one without a `detail` clears the oldest pending decision of its session
 * (one decision per role at a time). Only a `done` RULE_REVIEW clears; an issued one does not.
 */
export function pendingReview(events: readonly ReviewEvent[]): PendingReview[] {
  return scanReviews(events).pending;
}

/** Every decision that ever raised a review (cleared or not), in raise order. */
export function raisedReviews(events: readonly ReviewEvent[]): PendingReview[] {
  return scanReviews(events).raised;
}

/**
 * The issued actions that broke "no new ladder decision while a review is pending" (routing.fsl
 * D_review_before_next), by decision ref. The window of a decision runs from the time it became
 * due to the DONE of its RULE_REVIEW (naming it, or naming nothing); with no such done RULE_REVIEW
 * it is open. Any action of the session issued in the window other than RECEIVE, STOP, WAIT and
 * RULE_REVIEW (SYSTEM_KINDS) counts, and it stays recorded after the review is done.
 */
export function reviewViolations(
  events: readonly ReviewEvent[],
): Map<string, IssuedEvent[]> {
  const out = new Map<string, IssuedEvent[]>();
  const issued = events.filter((e): e is IssuedEvent => e.type === "issued");
  const doneAt = new Map<string, number>();
  const superseded = new Set<string>();
  for (const e of events) {
    if (e.type !== "done") continue;
    doneAt.set(e.id, Date.parse(e.done_at));
    if (e.result === REVIEW_SUPERSEDED) superseded.add(e.id);
  }
  for (const p of raisedReviews(events)) {
    const since = Date.parse(p.since);
    // the session that raised the review and the sessions that adopted its work since (S8)
    // An adopter's actions count only from the time it took the work over: what it did before
    // adopting (an unrelated ASK, say) never belonged to this review's window.
    const adopters = adopterSince(events, p.session);
    const owns = (session: string, at: string): boolean => {
      if (session === p.session) return true;
      const since = adopters.get(session);
      return since !== undefined && Date.parse(at) >= Date.parse(since);
    };
    // The window ends when the review is DONE, not when it is issued: the decision stays pending
    // (and blocks new decisions) until then, so an action issued in between is still a violation.
    // A RULE_REVIEW whose done is not (yet) recorded can only be said to have started: an action
    // issued after it is not provably inside the window (the done may precede it), so its window
    // ends at its issue; R5 is `unknown` for it anyway while no done is recorded.
    const closes = issued.filter((e) =>
      owns(e.session, e.issued_at) && e.kind === "RULE_REVIEW" && Date.parse(e.issued_at) > since &&
      (e.detail === undefined || e.detail === p.ref) && !superseded.has(e.id)
    ).map((e) => doneAt.get(e.id) ?? Date.parse(e.issued_at));
    const until = closes.length ? Math.min(...closes) : Infinity;
    const bad = issued.filter((e) =>
      owns(e.session, e.issued_at) && !SYSTEM_KINDS.includes(e.kind) && e.kind !== "RULE_REVIEW" &&
      Date.parse(e.issued_at) > since && Date.parse(e.issued_at) < until
    );
    if (bad.length) out.set(p.ref, bad);
  }
  return out;
}

function scanReviews(
  events: readonly ReviewEvent[],
): { pending: PendingReview[]; raised: PendingReview[] } {
  const issuedById = new Map<string, IssuedEvent>();
  const pending: PendingReview[] = [];
  const raised: PendingReview[] = [];
  const seen = new Set<string>(); // every ref ever raised: a repeated trigger never re-raises
  const raise = (p: PendingReview) => {
    if (seen.has(p.ref)) return;
    seen.add(p.ref);
    pending.push(p);
    raised.push(p);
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
        if (JUDGE_NO_ANSWER.includes(ev.result)) continue;
        raise({ ref: `judge:${a.id}`, kind: "judge", session: a.session, since: ev.done_at });
      } else if (a.kind === "RULE_REVIEW") {
        if (ev.result === REVIEW_SUPERSEDED) continue; // a handed-over review is still pending
        let i = a.detail !== undefined ? pending.findIndex((p) => p.ref === a.detail) : -1;
        if (i < 0 && a.detail === undefined) i = pending.findIndex((p) => p.session === a.session);
        if (i >= 0) pending.splice(i, 1);
      }
    }
  }
  return { pending, raised };
}

/**
 * True while a decision awaits RULE_REVIEW (for the work `session` owns, or any session when
 * omitted). Owned work includes a predecessor's whose work the session adopted (src/log/adopt.ts).
 */
export function blocksNewDecision(events: readonly ReviewEvent[], session?: string): boolean {
  if (session === undefined) return pendingReview(events).length > 0;
  const owned = adoptedSessions(events, session);
  return pendingReview(events).some((p) => owned.has(p.session));
}

/** The reviews pending for the work `session` owns, oldest first. */
export function ownedPendingReview(
  events: readonly ReviewEvent[],
  session: string,
): PendingReview[] {
  const owned = adoptedSessions(events, session);
  return pendingReview(events).filter((p) => owned.has(p.session));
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
  // an adopter's action counts as the session's own from the time it took the work over
  const adopters = adopterSince(events, session);
  let best: IssuedEvent | undefined;
  for (const e of events) {
    if (e.type !== "issued" || SYSTEM_KINDS.includes(e.kind)) continue;
    const since = adopters.get(e.session);
    if (e.session !== session && (since === undefined || e.issued_at < since)) continue;
    if (!(Date.parse(e.issued_at) > t)) continue;
    if (!best || Date.parse(e.issued_at) < Date.parse(best.issued_at)) best = e;
  }
  return best;
}
