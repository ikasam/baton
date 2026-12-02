// Who owns a session's work after a day start (S8, src/day/consume.ts).
//
// A day start runs under a NEW orchestrator session. What the predecessor left open (reviews,
// `other` turns, scenes, unreferenced human turns) is filtered by the predecessor's session name, so
// the new session would never see it. S8 therefore writes ONE `session_adopt {from, to}` event per
// predecessor and every session-filtered query of the orchestrator flow asks THIS module which
// session names a session owns. Ownership is exclusive: the work of `from` belongs to its adopter
// and no longer to `from`, so the predecessor decides nothing about it and is not woken for it.
//
// The fold is by log order. An event (from, to) makes `to` a root again (a session that returns after
// having been adopted owns its own and the adopter's work), then points `from` at `to`; no cycle can
// result. Pure: no I/O.

import type { LogEvent, SessionAdoptEvent } from "./actions.ts";

type Adopt = Pick<SessionAdoptEvent, "from" | "to" | "at">;

function ownerMap(events: readonly LogEvent[]): Map<string, Adopt> {
  const owner = new Map<string, Adopt>();
  for (const e of events) {
    if (e.type !== "session_adopt" || e.from === e.to) continue;
    owner.delete(e.to);
    owner.set(e.from, e);
  }
  return owner;
}

/** The session that owns `s` now: follows the adoptions forward to the last adopter. */
function rootOf(owner: Map<string, Adopt>, s: string): string {
  // Follow the chain to its root, however long (one link per day start or rollover, never
  // truncated); a cycle cannot form (see ownerMap) but is guarded so the walk always ends.
  let x = s;
  const seen = new Set<string>([x]);
  for (;;) {
    const n = owner.get(x);
    if (!n) return x;
    if (seen.has(n.to)) return x;
    seen.add(n.to);
    x = n.to;
  }
}

/**
 * The session names whose work `session` owns: itself and every session whose work it adopted
 * (directly or through a chain). EMPTY when `session` was itself adopted away: its work belongs to
 * its adopter now. Every session-filtered query of the orchestrator flow is `owned.has(x.session)`.
 */
export function adoptedSessions(events: readonly LogEvent[], session: string): Set<string> {
  const owner = ownerMap(events);
  if (owner.has(session)) return new Set();
  const out = new Set([session]);
  for (const from of owner.keys()) if (rootOf(owner, from) === session) out.add(from);
  return out;
}

/** True when the work of `session` was adopted by another session. */
export const isAdoptedAway = (events: readonly LogEvent[], session: string): boolean =>
  ownerMap(events).has(session);

/**
 * The sessions that now own `session`'s work (its adopters, nearest first), each with the time it
 * took the work over. Metrics that look for "the next action of the session" count an adopter's
 * action only from that time on.
 */
export function adopterSince(events: readonly LogEvent[], session: string): Map<string, string> {
  const owner = ownerMap(events);
  const out = new Map<string, string>();
  let x = session;
  let since = "";
  for (;;) {
    const n = owner.get(x);
    if (!n || out.has(n.to) || n.to === session) break;
    if (n.at > since) since = n.at;
    out.set(n.to, since);
    x = n.to;
  }
  return out;
}
