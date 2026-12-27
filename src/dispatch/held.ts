// Was an EPIC ever held by a worker? (R11(3), goal sk-w6pc: the limit is about an EPIC given to a
// worker.) The ONE predicate the report and the dispatcher share. Read from L1 alone, which is
// append-only, so a worker-held EPIC can never stop being one. Pure.

import type { LogEvent } from "../log/actions.ts";

/**
 * Ids of actions that never ran: closed `superseded` with no successful exec under their id (a
 * dispatch that ran and whose `next` came before the close did run).
 */
export function supersededWithoutRun(events: LogEvent[]): Set<string> {
  const ran = new Set(events.flatMap((e) => e.type === "exec" && e.ok && e.id ? [e.id] : []));
  return new Set(
    events.flatMap((e) =>
      e.type === "done" && e.result === "superseded" && !ran.has(e.id) ? [e.id] : []
    ),
  );
}

/**
 * The EPICs a worker ever held, each with the time (ms) of its first evidence. Evidence: a DISPATCH
 * of the EPIC itself (issued and not superseded-without-run, or a successful
 * `dispatch <epic> --to ...` exec, also one run by hand); a PLAN for it (issued, or any of its
 * execs); a CLOSE_EPIC issued for it; a worker's issued action whose input snapshot lists it as a
 * task of type epic. A time that cannot be read counts as 0 (held from the start).
 *
 * A dispatch or close of a task that is not an EPIC also lands in the map; harmless, since only
 * EPIC ids are ever looked up.
 */
export function workerHeldSince(events: LogEvent[]): Map<string, number> {
  const never = supersededWithoutRun(events);
  const held = new Map<string, number>();
  const add = (id: string, at: string) => {
    const t = Date.parse(at);
    const ms = Number.isNaN(t) ? 0 : t;
    held.set(id, Math.min(held.get(id) ?? ms, ms));
  };
  for (const e of events) {
    if (e.type === "exec") {
      const plan = /^plan (\S+) /.exec(e.command);
      const dispatch = e.ok ? /^dispatch (\S+) --to \S+$/.exec(e.command) : null;
      const id = plan?.[1] ?? dispatch?.[1];
      if (id) add(id, e.at);
    } else if (e.type === "issued") {
      if (e.task) {
        if (e.kind === "PLAN" || e.kind === "CLOSE_EPIC") add(e.task, e.issued_at);
        if (e.kind === "DISPATCH" && !never.has(e.id)) add(e.task, e.issued_at);
      }
      if (e.role !== "worker") continue;
      const tasks = (e.input as { tasks?: unknown } | null)?.tasks;
      if (!Array.isArray(tasks)) continue;
      for (const t of tasks as ({ id?: unknown; type?: unknown } | null)[]) {
        if (t?.type === "epic" && typeof t.id === "string") add(t.id, e.issued_at);
      }
    }
  }
  return held;
}

/** The EPICs a worker ever held (see workerHeldSince). */
export function workerHeldEpics(events: LogEvent[]): Set<string> {
  return new Set(workerHeldSince(events).keys());
}

/**
 * The EPIC a task's support is counted against (R11(3)): the TOPMOST ancestor-or-self of type epic
 * that a worker ever held, else the nearest one. So a child EPIC created under a full EPIC does not
 * start a new budget, and a parent that no worker held absorbs nothing. `chain` is the epic
 * ancestors-or-self, nearest first. The report and the dispatcher share this one function.
 */
export function countingEpic(
  chain: readonly string[],
  held: { has(id: string): boolean },
): string | undefined {
  return chain.findLast((id) => held.has(id)) ?? chain[0];
}
