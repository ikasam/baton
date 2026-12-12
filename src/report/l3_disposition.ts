// A disposition of a user-authored L3 event (spec §3.1, R3 and R15). The journal carries no request
// link and a gate about building baton itself never gets a baton action, so such an event would stay
// unmatched (R3) and pending (R15) for ever. The owner records what became of it:
// `baton event-disposed <journal-id> <request|none> --session <name>` writes an L1 `exec` event
// whose command is `l3_event_disposed <journal-id> <request|none>`.
//
// What it does: R15 stops waiting for an action on the event (it is listed as disposed, not as
// referenced); a named request attributes the event to it for R3. `none` attributes nothing: the
// event stays unmatched in R3 (it goes to the evaluator and the user), so a disposition never
// lowers a count.

import type { LogEvent } from "../log/actions.ts";

export const L3_DISPOSED = "l3_event_disposed";

export const NO_REQUEST = "none";

export interface L3Disposition {
  event: string;
  /** The request the event was attributed to, or null for `none`. */
  request: string | null;
  session: string;
  at: string;
}

/** The first valid disposition of each event (a later one does not change an earlier record). */
export function l3Dispositions(events: readonly LogEvent[]): Map<string, L3Disposition> {
  const out = new Map<string, L3Disposition>();
  for (const e of events) {
    if (e.type !== "exec" || !e.ok || !e.command.startsWith(`${L3_DISPOSED} `)) continue;
    const [event, request, ...extra] = e.command.slice(L3_DISPOSED.length + 1).trim().split(/\s+/);
    if (!event || !request || extra.length > 0 || out.has(event)) continue;
    out.set(event, {
      event,
      request: request === NO_REQUEST ? null : request,
      session: e.session,
      at: e.at,
    });
  }
  return out;
}

export const isJournalId = (s: string) => /^journal-[0-9]+$/.test(s);
export const isRequestId = (s: string) => /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(s);
