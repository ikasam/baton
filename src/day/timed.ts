// S4: the wake-due and overdue listing (spec Appendix A S4), read-only, through the task store's
// `bd` runner on the explicit beads dir (the same runner and clean environment as the stores).
//
//   wake-due: a task in beads status `deferred` (or `open`: bd wakes a passed snooze on its next
//             ready read) whose `defer_until` is at or before `now`
//   overdue:  a task that is not closed and whose bd `due_at` is before `now`, and an open request
//             (src/request/store.ts) whose fixed `request_due` is before `now`
//
// Nothing is written. A `bd` failure or an unexpected output throws: S4 reports it and stays.

import { RequestStore } from "../request/store.ts";
import { type BdRunner, defaultRunner } from "../store/beads.ts";
import type { TimedListing } from "./steps.ts";

interface Row {
  id: string;
  status: string;
  due_at?: string;
  defer_until?: string;
}

async function rows(
  run: BdRunner,
  beadsDir: string,
  session: string,
  args: string[],
): Promise<Row[]> {
  const r = await run(["list", ...args, "--limit", "0"], beadsDir, session);
  if (r.code !== 0) {
    throw new Error(`bd list failed (exit ${r.code}): ${r.stderr.trim() || r.stdout.trim()}`);
  }
  const data: unknown = JSON.parse(r.stdout);
  if (!Array.isArray(data)) throw new Error("unexpected bd output: not an array");
  return data.map((raw) => {
    const o = raw as Record<string, unknown>;
    if (typeof o !== "object" || o === null || typeof o.id !== "string") {
      throw new Error("unexpected bd output: a row has no id");
    }
    return {
      id: o.id,
      status: typeof o.status === "string" ? o.status : "",
      due_at: typeof o.due_at === "string" ? o.due_at : undefined,
      defer_until: typeof o.defer_until === "string" ? o.defer_until : undefined,
    };
  });
}

/** The listing as of `now`; throws when the store cannot be read. */
export async function readTimed(
  beadsDir: string,
  session: string,
  now: Date,
  run: BdRunner = defaultRunner,
): Promise<TimedListing> {
  const t = now.getTime();
  const all = new Map<string, Row>();
  for (const args of [[], ["--status", "deferred"]]) {
    for (const row of await rows(run, beadsDir, session, args)) all.set(row.id, row);
  }
  const wakeDue: string[] = [];
  const overdue = new Set<string>();
  for (const row of all.values()) {
    if (row.status === "closed") continue;
    // bd returns a snooze whose time passed to `open` on its next ready read, so an open task
    // with a past `defer_until` has just been woken: it is listed too
    if ((row.status === "deferred" || row.status === "open") && row.defer_until !== undefined) {
      const d = Date.parse(row.defer_until);
      if (!Number.isNaN(d) && d <= t) wakeDue.push(row.id);
    }
    if (row.due_at !== undefined) {
      const d = Date.parse(row.due_at);
      if (!Number.isNaN(d) && d < t) overdue.add(row.id);
    }
  }
  for (
    const v of await new RequestStore({ beadsDir, session, runner: run, clock: () => now }).list()
  ) {
    if (!v.valid || v.beadsStatus === "closed") continue;
    const d = Date.parse(v.state.due);
    if (!Number.isNaN(d) && d < t) overdue.add(v.id);
  }
  return { wakeDue: wakeDue.sort(), overdue: [...overdue].sort() };
}
