// R6 stall bookkeeping (spec §1): "the first L3/L4 instant at which a role has a CAN action and
// its session is not executing one, computed by `tick` as well as `next`". Both call these
// functions; the events they write are `stall` events of L1.
//
// Known limit: the origin is the first instant `tick` or `next` saw the CAN action, not the
// first instant the state itself allowed it; a stall that began and ended between two
// observations is not seen.

import { acceptsResult } from "../core/actions.ts";
import type { ActionLog, ActionRecord, LogEvent, StallEvent } from "../log/actions.ts";

export const isTurnEndKind = (k: string) => k === "WAIT" || k === "STOP";
/** Decisions that are not a CAN action: no stall exists for them. */
export const CAN_NOT = new Set(["WAIT", "STOP", "ROLLOVER", "RETIRE"]);
const ms = (iso: string) => Date.parse(iso);

/** Results baton itself writes into `done`. They are no report of the session. */
const BATON_RESULTS = new Set(["superseded", "precedent_hit"]);

/**
 * Whether the session itself reported this action done. A record written before `done_by`
 * existed counts only when baton could not have written that result: an ASK `filled` and every
 * result of a `WORK judge` are also written by baton, so they stay undecided (no evidence).
 */
export function reportedByAgent(a: ActionRecord): boolean {
  if (!a.done_at || a.result === undefined) return false;
  if (a.done_by !== undefined) return a.done_by === "agent";
  if (BATON_RESULTS.has(a.result) || !acceptsResult(a, a.result)) return false;
  if (a.kind === "ASK" && a.result === "filled") return false;
  return !(a.kind === "WORK" && a.detail === "judge");
}

/**
 * When the action is evidenced to have started, without a `started` line. `activity` is the first
 * L2 tool call after its issue, which is not necessarily this action's own (a sub-agent may have
 * run it). An action the session reported done had started by its done_at, so that bounds the
 * answer. One reported `failed` may never have started: only activity up to its done_at counts.
 */
function evidencedStart(a: ActionRecord, activity: string | null): string | null {
  if (!reportedByAgent(a)) return activity;
  const done = a.done_at!;
  // a judge's `failed` is one of its scene's answers, not a report that nothing ran
  if (a.result === "failed" && !(a.kind === "WORK" && a.detail === "judge")) {
    return activity && ms(activity) <= ms(done) ? activity : null;
  }
  return activity && ms(activity) < ms(done) ? activity : done;
}

export interface StallDeps {
  log: ActionLog;
  /** Earliest L2 tool call of the session strictly after `since` (an action's first event). */
  activityAfter(session: string, since: string): Promise<string | null>;
}

export interface StallCtx {
  at: string;
  /** L1 events; this module appends the stall events it writes. */
  events: LogEvent[];
  /** The session's actions. */
  mine: ActionRecord[];
  /** Filled for the caller's result, when it wants one. */
  opened?: string[];
  closed?: string[];
}

export function openStall(events: LogEvent[], session: string): StallEvent | undefined {
  let cur: StallEvent | undefined;
  for (const e of events) {
    if (e.type !== "stall" || e.session !== session) continue;
    cur = e.phase === "open" ? e : undefined;
  }
  return cur;
}

/** Whether a stall of the session was closed because this action started. */
export function closedAsStarted(events: LogEvent[], session: string, action: string): boolean {
  return events.some((e) =>
    e.type === "stall" && e.session === session && e.phase === "close" &&
    e.resolved === "started" && e.action === action
  );
}

/**
 * Close an open stall that an action has resolved (its `started_at`, or else the first transcript
 * event after its issue, no later than the done_at the session reported) or, when `can` is false and no action resolved it, that went away on
 * its own. Returns whether `open` (the action now pending) is already executing.
 */
export async function closeStalls(
  deps: StallDeps,
  session: string,
  c: StallCtx,
  can: boolean,
  open: ActionRecord | undefined,
): Promise<boolean> {
  let openIsStarted = !!open?.started_at;
  const cur = openStall(c.events, session);
  if (!cur) {
    // A start inferred from transcript activity is not in the action's own events: the stall
    // closure that recorded it is the memory, so the action never reads as unstarted again.
    return openIsStarted || (!!open && closedAsStarted(c.events, session, open.id));
  }
  const from = ms(cur.since);
  // An action issued before the stall began (preempted, left open) resolves it only with evidence
  // of its own inside it: a `started` line, or the done the session reported.
  const resumed = (a: ActionRecord) =>
    (!!a.started_at && ms(a.started_at) >= from) ||
    (!a.started_at && reportedByAgent(a) && ms(a.done_at!) >= from);
  // an action that already closed a stall resolves no later one with the same start
  const spent = new Set(
    c.events.flatMap((e) =>
      e.type === "stall" && e.session === session && e.resolved === "started" && e.action
        ? [e.action]
        : []
    ),
  );
  const eligible = c.mine
    // A superseded action never ran: it cannot be what resolved the stall.
    .filter((a) =>
      !isTurnEndKind(a.kind) && a.result !== "superseded" && !spent.has(a.id) &&
      (ms(a.issued_at) >= from || resumed(a))
    )
    .sort((a, b) => ms(a.issued_at) - ms(b.issued_at));
  // The EARLIEST EVIDENCED start, whatever the issue order: an earlier action that never started
  // (it failed with no start) or that was preempted must not mask a later one that did run.
  let cand: ActionRecord | undefined;
  let started: string | null = null;
  for (const a of eligible) {
    // no action starts before its issue, so none issued from here on can be earlier
    if (started && ms(started) <= ms(a.issued_at)) break;
    const after = ms(a.issued_at) >= from ? a.issued_at : cur.since;
    const s = a.started_at ?? evidencedStart(a, await deps.activityAfter(session, after));
    if (!s) continue;
    if (open && a.id === open.id) openIsStarted = true;
    if (!started || ms(s) < ms(started)) {
      cand = a;
      started = s;
    }
  }
  if (cand && started) {
    // A start that is only the done_at bound is no L2 event, and activity found after the origin
    // is not the first one of an action issued before it: neither writes a `started` line.
    if (started !== cand.done_at && ms(cand.issued_at) >= from) {
      await recordStarted(deps, cand, started);
    }
    const wrote = await deps.log.stall({
      session,
      phase: "close",
      since: cur.since,
      action: cand.id,
      started_at: started,
      resolved: "started",
    });
    if (wrote) c.closed?.push(session);
    c.events.push({
      type: "stall",
      session,
      phase: "close",
      at: c.at,
      since: cur.since,
      action: cand.id,
      started_at: started,
      resolved: "started",
    });
  } else if (!can) {
    // The CAN action went away (a WAIT, or a lifecycle STOP) and no start was found, even if an
    // issued-but-unstarted candidate exists: shutdown time is not stalled work, so the stall
    // closes here as `cleared` (never as `started`) instead of staying open for R6 to age.
    const wrote = await deps.log.stall({
      session,
      phase: "close",
      since: cur.since,
      resolved: "cleared",
    });
    if (wrote) c.closed?.push(session);
    c.events.push({
      type: "stall",
      session,
      phase: "close",
      at: c.at,
      since: cur.since,
      resolved: "cleared",
    });
  }
  return openIsStarted;
}

/** Open a stall when a CAN action exists, is not executing and none is open. */
export async function openStallIfNeeded(
  deps: StallDeps,
  session: string,
  c: StallCtx,
  can: boolean,
  openIsStarted: boolean,
  open: ActionRecord | undefined,
): Promise<void> {
  if (!can || openStall(c.events, session) || openIsStarted) return;
  let since = open && ms(open.issued_at) < ms(c.at) ? open.issued_at : c.at;
  // The session was progressing at the start that closed an earlier stall: a new one cannot reach
  // back over it (an action preempted by another is still older than that start).
  for (const e of c.events) {
    if (e.type !== "stall" || e.session !== session || e.resolved !== "started") continue;
    if (e.started_at && ms(e.started_at) > ms(since)) since = e.started_at;
  }
  if (await deps.log.stall({ session, phase: "open", since })) c.opened?.push(session);
  c.events.push({ type: "stall", session, phase: "open", at: c.at, since });
}

/** Close what is resolved, then open what is needed (the tick order). */
export async function updateStall(
  deps: StallDeps,
  session: string,
  c: StallCtx,
  can: boolean,
  open: ActionRecord | undefined,
): Promise<boolean> {
  let started = await closeStalls(deps, session, c, can, open);
  // An action with no command of its own (a WORK) never gets a `started` line from a command
  // run under it. Its start is the first L2 event of the session after the issue (spec §3.1):
  // when that exists, the action records it, with or without a stall.
  if (!started && can && open && open.kind === "WORK" && !open.started_at) {
    const s = await deps.activityAfter(session, open.issued_at);
    if (s) {
      await recordStarted(deps, open, s);
      started = true;
      // a stall still open for this session is resolved by this start too
      const cur = openStall(c.events, session);
      if (cur) {
        const wrote = await deps.log.stall({
          session,
          phase: "close",
          since: cur.since,
          action: open.id,
          started_at: s,
          resolved: "started",
        });
        if (wrote) c.closed?.push(session);
        c.events.push({
          type: "stall",
          session,
          phase: "close",
          at: c.at,
          since: cur.since,
          action: open.id,
          started_at: s,
          resolved: "started",
        });
      }
    }
  }
  await openStallIfNeeded(deps, session, c, can, started, open);
  return started;
}

/**
 * Append the `started` line of an action whose start is evidenced by L2, once. Only a WORK gets
 * an inferred line: it has no command to write one, and for the other kinds `started_at` gates
 * behaviour (the notify retry reads it as "answered"), so it stays the command's own record. An
 * evidenced time after the action's `done_at` is not a start of it.
 */
async function recordStarted(deps: StallDeps, a: ActionRecord, at: string): Promise<void> {
  if (a.started_at || a.kind !== "WORK") return;
  if (a.done_at && ms(at) > ms(a.done_at)) return;
  await deps.log.started(a.id, at);
  a.started_at = at;
}
