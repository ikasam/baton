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

/** None of the named actors has a row in the journal (a mistyped name, trimmed rows, or no action yet). */
export class NoUserRowsError extends Error {}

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
    throw new NoUserRowsError(
      "no row of the named user actor(s) is in the journal (a mistyped name, or rows trimmed by " +
        "retention)",
    );
  }
  return out;
}

/**
 * The user actors named in `dispatch-policy.json` (`userActors`, a list of non-empty strings) of the
 * state dir; none when the file is absent, unreadable or has no such list. `next` uses them when
 * `--user-actor` is not given.
 */
export async function readPolicyUserActors(
  stateDir: string,
  read: (path: string) => Promise<string> = (p) => Deno.readTextFile(p),
): Promise<string[]> {
  try {
    const o: unknown = JSON.parse(await read(`${stateDir}/dispatch-policy.json`));
    const v = typeof o === "object" && o !== null
      ? (o as Record<string, unknown>).userActors
      : null;
    return Array.isArray(v)
      ? v.filter((a): a is string => typeof a === "string" && a !== "" && a.trim() === a)
      : [];
  } catch {
    return [];
  }
}

/**
 * The slash commands named in `dispatch-policy.json` (`handledCommands`, a list of `/name`): a turn
 * that is exactly `<command> <word>` of one of them is audited with its command and argument, so a
 * precedent rule can settle a repeat (bt-rcq.53). None when the file or the list is absent.
 */
export async function readPolicyHandledCommands(
  stateDir: string,
  read: (path: string) => Promise<string> = (p) => Deno.readTextFile(p),
): Promise<string[]> {
  try {
    const o: unknown = JSON.parse(await read(`${stateDir}/dispatch-policy.json`));
    const v = typeof o === "object" && o !== null
      ? (o as Record<string, unknown>).handledCommands
      : null;
    return Array.isArray(v)
      ? v.filter((a): a is string => typeof a === "string" && /^\/[\w.:-]+$/.test(a))
      : [];
  } catch {
    return [];
  }
}

/**
 * The ids of the user's events on `task` that an action issued now for that task must reference
 * (R15): events strictly before `now` (`report` selects only actions issued strictly after an event, so an event at the very same instant waits for the next action) that no earlier action already lists in its `refs`. `report`
 * charges an event to the first action issued for its task after it, so the first such `next`
 * carries it and later ones do not repeat it.
 */
export function userEventRefsFor(
  events: readonly L3Event[],
  task: string,
  now: string,
  alreadyReferenced: ReadonlySet<string>,
): string[] {
  const t = Date.parse(now);
  return events
    .filter((e) => e.task === task && Date.parse(e.at) < t && !alreadyReferenced.has(e.id))
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
    .map((e) => e.id);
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
