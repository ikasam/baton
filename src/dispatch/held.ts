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
 * The EPICs a worker ever held. Evidence: a DISPATCH of the EPIC itself (issued and not
 * superseded-without-run, or a successful `dispatch <epic> --to ...` exec, also one run by hand);
 * a PLAN for it (issued, or any of its execs); a CLOSE_EPIC issued for it; a worker's issued action
 * whose input snapshot lists it as a task of type epic.
 *
 * A dispatch or close of a task that is not an EPIC also lands in the set; harmless, since only
 * EPIC ids are ever looked up.
 */
export function workerHeldEpics(events: LogEvent[]): Set<string> {
  const never = supersededWithoutRun(events);
  const held = new Set<string>();
  for (const e of events) {
    if (e.type === "exec") {
      const plan = /^plan (\S+) /.exec(e.command);
      const dispatch = e.ok ? /^dispatch (\S+) --to \S+$/.exec(e.command) : null;
      const id = plan?.[1] ?? dispatch?.[1];
      if (id) held.add(id);
    } else if (e.type === "issued") {
      if (e.task) {
        if (e.kind === "PLAN" || e.kind === "CLOSE_EPIC") held.add(e.task);
        if (e.kind === "DISPATCH" && !never.has(e.id)) held.add(e.task);
      }
      if (e.role !== "worker") continue;
      const tasks = (e.input as { tasks?: unknown } | null)?.tasks;
      if (!Array.isArray(tasks)) continue;
      for (const t of tasks as ({ id?: unknown; type?: unknown } | null)[]) {
        if (t?.type === "epic" && typeof t.id === "string") held.add(t.id);
      }
    }
  }
  return held;
}
