// The ONE adoption of a predecessor orchestrator session's work (src/log/adopt.ts is the ownership
// fold; this is the writer). Used by every path that hands a session's work to another:
//   - S8 of the day start (src/day/start.ts, src/day/consume.ts): EVERY earlier orchestrator session,
//     once, before any item is consumed, then each item's owner (a session the L6 sweep did not know);
//   - the successor of an allowed mid-day rollover, at its first writing `next` (src/cli/main.ts).
//
// Adopting `from` by `to` is: ONE L1 event `session_adopt {from, to, record}` (every session-filtered
// query of the orchestrator flow then reads `from`'s work, and the work that ARRIVES later under
// `from` such as a gate closing or a review raised afterwards, as `to`'s), then the open actions of
// `from` that the ordinary decision issues again (RECEIVE / ASK / RULE_REVIEW / judge / DISPATCH) are
// closed `superseded`. A session that was adopted away owns nothing: it is not woken for work and is
// never offered a DISPATCH. Everything that could refuse is checked BEFORE the first write
// (`planHandover` throws: a partial effect under an open action cannot be handed over truthfully),
// so a refusal moves nothing. Idempotent: the event is written once per (from, to), the closes only
// for what is still open.

import type { ActionLog, ActionRecord, LogEvent } from "../log/actions.ts";
import { adopterSince, isAdoptedAway } from "../log/adopt.ts";
import type { SessionRegistry } from "../log/sessions.ts";
import { judgeIntent } from "../request/scene.ts";

/** The open actions of a predecessor the ordinary decision issues again to the new session. */
const isHandOverAction = (a: ActionRecord) =>
  a.role === "orchestrator" && !a.done_at &&
  (a.kind === "RECEIVE" || a.kind === "ASK" || a.kind === "RULE_REVIEW" || a.kind === "DISPATCH" ||
    (a.kind === "WORK" && a.detail === "judge"));

const execUnder = (events: readonly LogEvent[], id: string, prefix = "") =>
  events.some((e) => e.type === "exec" && e.ok && e.id === id && e.command.startsWith(prefix));

/**
 * The open actions of `from` to close `superseded`; throws when one has a partial effect (an ASK
 * that already opened its gate, a RECEIVE or RULE_REVIEW with an exec under its id). Pure, no write.
 */
export function planHandover(
  events: readonly LogEvent[],
  actions: ReadonlyMap<string, ActionRecord>,
  from: string,
): ActionRecord[] {
  const sweep: ActionRecord[] = [];
  for (const a of actions.values()) {
    if (a.session !== from || !isHandOverAction(a)) continue;
    // a committed judgment is finished by the new session's own ladder (never dropped)
    if (a.kind === "WORK" && judgeIntent(events, a.id)) continue;
    if (a.kind === "ASK" && execUnder(events, a.id, "gate open ")) {
      throw new Error(
        `the ASK ${a.id} of ${from} already opened its gate but is not closed: finish it ` +
          "(`baton done`) before its work is taken over; nothing moved",
      );
    }
    if ((a.kind === "RECEIVE" || a.kind === "RULE_REVIEW") && execUnder(events, a.id)) {
      throw new Error(
        `the ${a.kind} ${a.id} of ${from} has a partial effect recorded but is not closed: ` +
          "finish it (`baton done`) before its work is taken over; nothing moved",
      );
    }
    sweep.push(a);
  }
  return sweep;
}

/** Hand the work of `from` over to `to`. Idempotent; returns the ids closed `superseded`. */
export async function adoptSession(
  log: ActionLog,
  from: string,
  to: string,
  record: string,
  planned?: ActionRecord[],
): Promise<{ from: string; superseded: string[] }> {
  const events = await log.events();
  const sweep = planned ?? planHandover(events, await log.actions(), from);
  // once per (from, to): a different record of the same hand-over never writes a second event
  if (!adopterSince(events, from).has(to)) await log.adopt({ from, to, record });
  const superseded: string[] = [];
  for (const a of sweep) {
    const now = (await log.actions()).get(a.id);
    if (now && !now.done_at) {
      await log.done(a.id, "superseded");
      superseded.push(a.id);
    }
  }
  return { from, superseded };
}

/**
 * The orchestrator sessions that came before `to` and whose work `to` does not own yet: every
 * session of L6 with role orchestrator plus every session that issued an orchestrator action in L1
 * (a session never registered in L6 still leaves work), not `to`, not already adopted away. With
 * `onlyRetired` only L6 records retired or retiring (a rollover's predecessor).
 */
export async function earlierOrchestrators(
  deps: { log: ActionLog; registry: Pick<SessionRegistry, "list"> },
  to: string,
  events: readonly LogEvent[],
  opts: { onlyRetired?: boolean } = {},
): Promise<string[]> {
  const out = new Set<string>();
  const l6 = await deps.registry.list();
  for (const r of l6) {
    if (r.role !== "orchestrator") continue;
    if (opts.onlyRetired && r.state !== "retired" && r.state !== "retiring") continue;
    out.add(r.id);
  }
  if (!opts.onlyRetired) {
    for (const a of (await deps.log.actions()).values()) {
      if (a.role === "orchestrator") out.add(a.session);
    }
  }
  // A session already adopted by `to` whose hand-over was cut short (the event was written, the
  // `superseded` closes of its open actions were not) still belongs in the sweep: the adoption
  // event alone is not completion.
  const actions = await deps.log.actions();
  const unfinished = (s: string) =>
    adopterSince(events, s).has(to) && planHandover(events, actions, s).length > 0;
  return [...out].filter((s) => s !== to && (!isAdoptedAway(events, s) || unfinished(s))).sort();
}

/**
 * Adopt every earlier orchestrator session by `to`, once. Every refusal is checked for ALL of them
 * before the first write: a predecessor that cannot be handed over truthfully fails the whole call
 * (nothing moved). Returns what was adopted, for the report line.
 */
export async function adoptEarlierOrchestrators(
  deps: { log: ActionLog; registry: Pick<SessionRegistry, "list"> },
  to: string,
  record: string,
  opts: { onlyRetired?: boolean } = {},
): Promise<{ from: string; superseded: string[] }[]> {
  const events = await deps.log.events();
  const froms = await earlierOrchestrators(deps, to, events, opts);
  const actions = await deps.log.actions();
  const plans = froms.map((from) => ({ from, sweep: planHandover(events, actions, from) }));
  const out: { from: string; superseded: string[] }[] = [];
  for (const p of plans) out.push(await adoptSession(deps.log, p.from, to, record, p.sweep));
  return out;
}
