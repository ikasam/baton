// `other` turns (spec §3.3): a human turn no known token fits needs an ASK. `next --as
// orchestrator` looks the turn up in the rule store: a hit records it as handled (no gate), a miss
// issues an ASK (src/request/gate_flow.ts). A turn is never silently dropped: it stays pending
// until resolved.
//
// Resolved when a later reference exists (a `receive_ref` answer/comment for the same turn, or a
// non-`other` `receive_class` of it) or an explicit handled record: an `exec` event whose command
// is `receive_other_handled <turn>` (written by a precedent hit, by the ASK `done`, or by
// `baton other-handled`).

import type { LogEvent } from "../log/actions.ts";

export const OTHER_HANDLED = "receive_other_handled";

export interface PendingOther {
  turn: string;
  action: string;
  session: string;
  at: string;
}

export function pendingOther(events: LogEvent[]): PendingOther[] {
  const open = new Map<string, PendingOther>();
  for (const e of events) {
    if (e.type === "receive_other") {
      open.set(e.turn, { turn: e.turn, action: e.action, session: e.session, at: e.at });
    } else if (e.type === "receive_ref") {
      const o = open.get(e.turn);
      if (o && e.action !== o.action) open.delete(e.turn);
    } else if (e.type === "receive_class") {
      const o = open.get(e.turn);
      if (o && e.action !== o.action && e.token !== "other") open.delete(e.turn);
    } else if (e.type === "exec" && e.ok && e.command.startsWith(`${OTHER_HANDLED} `)) {
      open.delete(e.command.slice(OTHER_HANDLED.length + 1).trim());
    }
  }
  return [...open.values()];
}

/** Written once the settlement of a turn by a rule was printed: the dedupe of the line. */
export const RULE_SETTLED_SHOWN = "rule_settled_shown";

export interface RuleSettled {
  turn: string;
  rule: string;
  outcome: string;
}

/**
 * The turns a precedent HIT settled (the handled exec carries `{rule, outcome}` in its detail)
 * whose settlement was not printed yet. The orchestrator's `next` prints one line for each and
 * then records `rule_settled_shown <turn>`; a turn is never dropped without the user seeing it.
 */
export function unshownRuleSettled(
  events: LogEvent[],
  session: string | ReadonlySet<string>,
): RuleSettled[] {
  const mine = typeof session === "string" ? new Set([session]) : session;
  const shown = new Set<string>();
  for (const e of events) {
    if (e.type === "exec" && e.ok && e.command.startsWith(`${RULE_SETTLED_SHOWN} `)) {
      shown.add(e.command.slice(RULE_SETTLED_SHOWN.length + 1).trim());
    }
  }
  const out: RuleSettled[] = [];
  for (const e of events) {
    if (
      e.type !== "exec" || !e.ok || !mine.has(e.session) || e.id !== null ||
      !e.command.startsWith(`${OTHER_HANDLED} `) || !e.detail
    ) continue;
    const turn = e.command.slice(OTHER_HANDLED.length + 1).trim();
    if (shown.has(turn)) continue;
    try {
      const d = JSON.parse(e.detail) as { rule?: unknown; outcome?: unknown };
      if (typeof d.rule === "string" && typeof d.outcome === "string") {
        out.push({ turn, rule: d.rule, outcome: d.outcome });
      }
    } catch { /* a gate:<id> detail: not a rule settlement */ }
  }
  return out;
}
