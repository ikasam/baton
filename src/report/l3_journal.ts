// The user-authored L3 events (spec §3.1 R2, R3, R15) read from the beads events journal
// (`bd events export`, JSON lines: seq, ts, op, issue_id, actor, ...). A row whose `actor` is one of
// the named user actors is a user-authored event: a gate answer or close, a comment, an update. The
// journal is the only record of who made a mutation, so the caller must name the user's actor(s);
// with none named nothing is claimed (the report keeps R2, R3 and R15 `unknown`).
//
// Never a pass for want of evidence: a journal in which none of the named actors appears at all
// (a mistyped name, or rows already trimmed by retention) and a row of a named actor that cannot
// be read both throw, so the report leaves the events not observed. A `create` is not an
// intervention (it starts a request or a task), so it is not an event.
//
// Known limits: the journal is per replica and bounded by bd's retention (7 days or 100k rows by
// default), so an older user event is gone from it; the events carry no request link.

import { type BdRunner, defaultRunner } from "../store/beads.ts";
import type { L3Event } from "./report.ts";

/** Parses the JSON lines of `bd events export` into the events of `userActors`; throws when unsafe. */
export function userEventsOf(text: string, userActors: readonly string[]): L3Event[] {
  const users = new Set(userActors);
  const out: L3Event[] = [];
  let seen = 0;
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    const o: unknown = JSON.parse(line);
    if (typeof o !== "object" || o === null) throw new Error("unexpected journal row");
    const r = o as Record<string, unknown>;
    if (typeof r.actor !== "string" || !users.has(r.actor)) continue;
    seen++;
    if (
      typeof r.ts !== "string" || typeof r.op !== "string" || typeof r.issue_id !== "string" ||
      (typeof r.seq !== "number" && typeof r.seq !== "string")
    ) {
      throw new Error(`a journal row of ${r.actor} cannot be read (seq ${String(r.seq)})`);
    }
    if (r.op === "create") continue;
    out.push({ id: `journal-${r.seq}`, at: r.ts, kind: r.op, task: r.issue_id });
  }
  if (userActors.length > 0 && seen === 0) {
    throw new Error(
      "no row of the named user actor(s) is in the journal (a mistyped name, or rows trimmed by " +
        "retention)",
    );
  }
  return out;
}

/** Reads the journal of `beadsDir` and returns the user's events; throws when it cannot be read. */
export async function readUserL3Events(
  beadsDir: string,
  userActors: readonly string[],
  run: BdRunner = defaultRunner,
): Promise<L3Event[]> {
  const r = await run(["events", "export"], beadsDir, "report");
  if (r.code !== 0) {
    throw new Error(
      `bd events export failed (exit ${r.code}): ${r.stderr.trim() || r.stdout.trim()}`,
    );
  }
  return userEventsOf(r.stdout, userActors);
}
