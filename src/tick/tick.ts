// `baton tick` (spec §3.1): script only, no LLM. For every active worker session it computes
// what `next` would return, notifies the session only when that is actionable and the session
// is idle (never for WAIT or STOP), keeps the R6 stall origins, and runs the audit from its
// cursor. All I/O arrives through `TickDeps`.

import type { StopReason } from "../core/actions.ts";
import { decide, isParked, type TaskView, type WorkerView } from "../core/decide.ts";
import { epicActionOf } from "../epic/model.ts";
import { textHash } from "../audit/hash.ts";
import type { AuditSummary } from "../audit/audit.ts";
import type { ActionLog, ActionRecord, Clock, DeliveryEvent, LogEvent } from "../log/actions.ts";
import { isGoneState, type SessionRecord } from "../log/sessions.ts";
import type { TaskStore } from "../store/port.ts";
import { decideWithJev, type JevConfig, type JevPort } from "../classify/jev.ts";
import { actionTask, isRedecidedKind, openActionHolds, stillDecided } from "./premise.ts";
import { CAN_NOT, isTurnEndKind, openStall, updateStall } from "./stall.ts";
import type { TickStateStore } from "./state.ts";

/** Bound of one adapter state read for the L4 record. */
export const STATE_READ_TIMEOUT_MS = 15_000;

/** Default wait before a notify is repeated (see `TickDeps.notifyRetryMs`). */
export const NOTIFY_RETRY_MS = 10 * 60_000;
/** Default cap on repeated notifies of one pending decision. */
export const NOTIFY_MAX_RETRIES = 3;

/** The fixed prompt of `notify` (spec §3.1): no content, only "run baton next". */
export const NOTIFY_TEXT = "run baton next";

export type NotifyResult = "delivered" | "busy_timeout" | "dialog" | "gone";
export type RuntimeState =
  | "absent"
  | "starting"
  | "idle"
  | "working"
  | "dialog"
  | "exited"
  | "unknown";

/** The two runtime-adapter operations tick uses; structurally the adapter port's. */
export interface Notifier {
  notify(handle: string): Promise<NotifyResult>;
  state(handle: string, onUnknown?: (why: string) => void): Promise<RuntimeState>;
  /** The text `notify` delivers, when the adapter knows it; else NOTIFY_TEXT is hashed. */
  readonly notifyText?: string;
}

/** One L4 reading: the adapter state of a session, or `not_read`/`unknown` with the reason. */
export interface SessionStateReading {
  state: string;
  reason?: string;
  at: string;
}

/** Bound of the failure detail kept in an L4 reason. */
const REASON_DETAIL_MAX = 200;

/** One line, bounded, without home directory paths (a herdr message may name its socket). */
function reasonDetail(why: string): string {
  return why.replace(/\s+/g, " ").trim().replace(/\/(Users|home)\/[^\s'")]*/g, "<path>")
    .slice(0, REASON_DETAIL_MAX);
}

/**
 * Reads one session's adapter state for the L4 record (spec §3.1), shared by `tick` (every
 * registered session) and `next` (its own session). A gone session or one with no adapter handle
 * is `not_read` with the reason; a read that fails, times out, or answers `unknown` is `unknown`
 * with a reason (and the adapter's detail when it gives one), so a state is never recorded
 * without evidence. The read is bounded, so one hung pane cannot hold the caller.
 */
export async function readSessionState(
  rec: Pick<SessionRecord, "state" | "handle">,
  notifier: Pick<Notifier, "state"> | undefined,
  clock: Clock,
  timeoutMs?: number,
): Promise<SessionStateReading> {
  if (isGoneState(rec.state)) {
    return { state: "not_read", reason: `L6 state ${rec.state}`, at: clock().toISOString() };
  }
  if (!rec.handle) {
    return { state: "not_read", reason: "no adapter handle", at: clock().toISOString() };
  }
  if (!notifier) {
    return { state: "not_read", reason: "no runtime adapter", at: clock().toISOString() };
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  let detail: string | undefined;
  const withDetail = (reason: string) => detail ? `${reason}: ${reasonDetail(detail)}` : reason;
  try {
    const state = await Promise.race([
      notifier.state(rec.handle, (why) => detail = why),
      new Promise<never>((_, rej) => {
        timer = setTimeout(() => rej(new Error("timeout")), timeoutMs ?? STATE_READ_TIMEOUT_MS);
      }),
    ]);
    // The production adapter answers a failed read with "unknown" instead of throwing: that is
    // recorded with a reason too, so an unknown state is never without evidence.
    return {
      state: state as string,
      reason: state === "unknown"
        ? withDetail("the adapter could not read the pane state")
        : undefined,
      at: clock().toISOString(),
    };
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    const timedOut = message === "timeout";
    if (!timedOut) detail = message;
    const reason = withDetail(`the adapter state read ${timedOut ? "timed out" : "failed"}`);
    return { state: "unknown", reason, at: clock().toISOString() };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * The pane of the caller's own orchestrator session: a self-registered one has no handle in L6 but
 * runs in the pane its process env names (`HERDR_PANE_ID`). `own` says whether the record is the
 * caller's; any other record without a handle gets no pane.
 */
export function ownPaneOf(
  rec: Pick<SessionRecord, "role" | "handle">,
  own: boolean,
  paneEnv: string | undefined,
): string | undefined {
  return own && rec.role === "orchestrator" && !rec.handle ? paneEnv || undefined : undefined;
}

export interface TickDeps {
  clock: Clock;
  newId(): string;
  sessions: { list(): Promise<SessionRecord[]> };
  makeStore(session: string): TaskStore;
  readStop(): Promise<StopReason | undefined>;
  /** The record instance id of the active day_end / away stop (put in the input snapshot). */
  readRecord?(): Promise<string | undefined>;
  /** The session's context evidence (`near` / `far` / `unknown`); omitted = not read. */
  readContext?(session: string): Promise<"near" | "far" | "unknown">;
  /**
   * Attaches the facts of each started EPIC (children, PR states) to the session's tasks, as `next`
   * reads them (src/epic/facts.ts `attachEpicFacts`); omitted = the tasks as listed (an EPIC is then
   * held, never planned or closed).
   */
  attachEpics?(session: string, tasks: TaskView[]): Promise<TaskView[]>;
  log: ActionLog;
  notifier: Notifier;
  tickState: TickStateStore;
  /** Earliest L2 tool call of the session strictly after `since` (an action's first event). */
  activityAfter(session: string, since: string): Promise<string | null>;
  /** Runs the audit from its cursor; omitted = no audit. */
  audit?: () => Promise<AuditSummary>;
  /** Consecutive `unknown` ticks before a REPORT-needed marker (default 3). */
  unknownLimit?: number;
  /**
   * Retry window of a notify, measured on the injected clock (default NOTIFY_RETRY_MS, 10 min;
   * pick a value of at least one tick interval). When the same decision is still pending, the
   * last notify is at least this old and it did not lead to a started action (a stall is still
   * open, or no action was issued since), the notify is sent again. Repeats are capped by
   * `maxNotifyRetries` (default 3) per decision, so a session that never answers is not spammed.
   */
  notifyRetryMs?: number;
  /**
   * The pane to read for the L4 record of a session that has no handle: the caller's own session
   * only (`ownPaneOf`); omitted or undefined = `not_read`. Read only, never stored or notified.
   */
  ownPane?(rec: SessionRecord): string | undefined;
  /** Bound of one L4 state read (default STATE_READ_TIMEOUT_MS). */
  stateReadTimeoutMs?: number;
  maxNotifyRetries?: number;
  /** Jev, for labeling an `unknown` screen in the record only; omitted = no labeling. */
  jev?: { config: JevConfig; port: JevPort };
}

/** The pseudo-kind (src/rules/kinds.ts) of screen labeling. */
const SCREEN_LABEL_KIND = "screen_state_label";

export type TickOutcome =
  | "notified"
  | "not_actionable"
  | "not_idle"
  | "already_notified"
  | "state_unknown"
  | "not_delivered"
  | "error";

export interface SessionTick {
  session: string;
  decision?: string;
  state?: RuntimeState;
  outcome: TickOutcome;
  detail?: string;
}

export interface TickResult {
  at: string;
  sessions: SessionTick[];
  notified: string[];
  stallsOpened: string[];
  stallsClosed: string[];
  /** Sessions whose runtime state was `unknown` for `unknownLimit` ticks in a row. */
  needsReport: { session: string; reason: "state_unknown"; ticks: number }[];
  audit: AuditSummary | { error: string } | null;
}

const ms = (iso: string) => Date.parse(iso);

interface Decision {
  kind: string;
  label: string;
  fingerprint: string;
  /** The task the decision is about, if any: only its comments make a notify due again (bt-1up). */
  task?: string;
  /** The action open in L1 that `next` would print again, if that is the source. */
  open?: ActionRecord;
}

/** The input snapshot, in the exact shape `baton next` records in L1. */
export function snapshot(session: string, view: WorkerView): unknown {
  // A take is a CAN action only for an owner that holds nothing but EPICs (the decision's own
  // condition): with another task held, the worker legitimately waits, so it is recorded as none.
  const onlyEpics = view.tasks.every((t) => t.type === "epic");
  const actionOf = (t: WorkerView["tasks"][number]) => {
    const a = epicActionOf(t.id, t.epic);
    return a === "take" && !onlyEpics ? "none" : a;
  };
  return {
    session,
    lifecycle_stop: view.lifecycleStop ?? null,
    // the record INSTANCE of a day_end / away stop (E2 skips a worker that got STOP under it); the
    // key exists only when there is one, so snapshots of runs without a machine are unchanged
    ...(view.lifecycleRecord ? { record: view.lifecycleRecord } : {}),
    tasks: view.tasks.map((t) => ({
      id: t.id,
      status: t.state.status,
      assignee: t.state.assignee,
      open_blockers: t.openBlockers,
      // a new comment is a changed input (R14); the key exists only when the store counts them
      ...(t.commentCount !== undefined ? { comments: t.commentCount } : {}),
      // an EPIC is not plain work: R11(1) reads whether a PLAN or a CLOSE_EPIC was due (`plan`,
      // `close`, `none`, or `unknown` when its children could not be read)
      ...(t.type === "epic"
        ? {
          type: "epic",
          ...(t.state.status === "InProgress" && !isParked(t) && t.openBlockers.length === 0
            ? { epic_action: actionOf(t) }
            : {}),
        }
        : {}),
    })),
    // the worker's context evidence is an input of the decision (reason 2), so a changed evidence
    // is a changed input (R14); the key exists only when the view carries the reading
    ...(view.context !== undefined ? { context: view.context } : {}),
  };
}

/**
 * The worker's context evidence for a decision: no stop (a stop outranks and needs no read) and a
 * reader; any failure is `unknown`, which never gives reason 2 and never fails the caller.
 */
export async function readContextOf(
  read: ((session: string) => Promise<"near" | "far" | "unknown">) | undefined,
  session: string,
  stop: StopReason | undefined,
): Promise<"near" | "far" | "unknown" | undefined> {
  if (!read) return undefined;
  if (stop) return "unknown";
  try {
    return await read(session);
  } catch {
    return "unknown";
  }
}

export async function runTick(deps: TickDeps): Promise<TickResult> {
  const at = deps.clock().toISOString();
  const limit = deps.unknownLimit ?? 3;
  const result: TickResult = {
    at,
    sessions: [],
    notified: [],
    stallsOpened: [],
    stallsClosed: [],
    needsReport: [],
    audit: null,
  };
  const unknown = await deps.tickState.load();
  const events = await deps.log.events();
  const actions = await deps.log.actions();
  const stop = await deps.readStop();
  const record = stop ? await deps.readRecord?.() : undefined;
  const notifyText = deps.notifier.notifyText ?? NOTIFY_TEXT;
  const hash = await textHash(notifyText);

  const registered = await deps.sessions.list();
  // L4: one adapter-state record per registered session per tick. The reads run concurrently, each
  // bounded, so one hung pane cannot hold the tick. This reading is the record only: the decision
  // to notify reads the state again right before it (below), so it is never decided on a stale one.
  const readings = await Promise.all(
    registered.map((rec) => {
      const pane = rec.handle ? undefined : deps.ownPane?.(rec);
      return readSessionState(
        pane ? { ...rec, handle: pane } : rec,
        deps.notifier,
        deps.clock,
        deps.stateReadTimeoutMs,
      );
    }),
  );
  for (let i = 0; i < registered.length; i++) {
    const { state, reason, at: readAt } = readings[i];
    try {
      await deps.log.runtime({
        session: registered[i].id,
        state,
        at: readAt,
        ...(reason ? { reason } : {}),
      });
    } catch { /* a record that cannot be written must not stop the tick */ }
  }

  for (const rec of registered) {
    // a stopped, retired or retiring session is never woken (src/dispatch/notify.ts `isGone`)
    if (rec.role !== "worker" || isGoneState(rec.state)) continue;
    try {
      const st = await tickSession(deps, rec, {
        at,
        events,
        mine: [...actions.values()].filter((a) => a.session === rec.id),
        stop,
        record,
        hash,
        unknown,
        limit,
        result,
      });
      result.sessions.push(st);
    } catch (e) {
      result.sessions.push({
        session: rec.id,
        outcome: "error",
        detail: e instanceof Error ? e.message : String(e),
      });
    }
  }
  await deps.tickState.save(unknown);

  if (deps.audit) {
    try {
      result.audit = await deps.audit();
    } catch (e) {
      result.audit = { error: e instanceof Error ? e.message : String(e) };
    }
  }
  return result;
}

interface Ctx {
  at: string;
  events: LogEvent[];
  mine: ActionRecord[];
  stop: StopReason | undefined;
  record: string | undefined;
  hash: string;
  unknown: Record<string, number>;
  limit: number;
  result: TickResult;
}

/**
 * The comment counts of the given tasks as a key suffix; empty when no store reported one or every
 * count is 0, so a task nobody commented on keeps the key it had (no duplicate notify at upgrade).
 */
export function commentsKey(tasks: WorkerView["tasks"]): string {
  const counted = tasks.filter((t) => (t.commentCount ?? 0) > 0)
    .map((t) => `${t.id}:${t.commentCount}`).sort();
  return counted.length === 0 ? "" : `|comments=${counted.join(",")}`;
}

async function tickSession(deps: TickDeps, rec: SessionRecord, c: Ctx): Promise<SessionTick> {
  const session = rec.id;
  const listed = c.stop ? [] : await deps.makeStore(session).listSessionTasks();
  const view: WorkerView = {
    session,
    tasks: deps.attachEpics ? await deps.attachEpics(session, listed) : listed,
    lifecycleStop: c.stop,
    lifecycleRecord: c.record,
    context: await readContextOf(deps.readContext, session, c.stop),
  };
  // `next` prints an open action again instead of deciding anew (a stop comes first), but only
  // while its premise holds (the shared check): a stale WORK is superseded there, and here it is
  // not a pending decision, so it causes no notify and no stall.
  let mine = c.mine;
  let open = c.stop ? undefined : [...mine].reverse().find((a) => !a.done_at);
  if (open && !(await openActionHolds(open, () => deps.makeStore(session)))) {
    const stale = open.id;
    mine = mine.filter((a) => a.id !== stale);
    open = undefined;
  }
  // An open worker ROLLOVER, PLAN or CLOSE_EPIC is re-printed by `next` only while the same one is
  // still decided (its evidence, tasks or the epic's children may have changed since): otherwise it
  // is superseded there, so it is no pending decision here either (no empty wake-up, R14).
  if (open && isRedecidedKind(open.kind)) {
    const now = decide("worker", view);
    if (!stillDecided(open, now)) {
      const stale = open.id;
      mine = mine.filter((a) => a.id !== stale);
      open = undefined;
    }
  }
  let d: Decision;
  if (open && !isTurnEndKind(open.kind)) {
    d = {
      kind: open.kind,
      label: open.task ? `${open.kind} ${open.task}` : open.kind,
      task: open.task ?? undefined,
      fingerprint: JSON.stringify([
        open.kind,
        open.task ?? null,
        open.detail ?? null,
        open.commands,
      ]),
      open,
    };
  } else {
    const a = decide("worker", view);
    const detail = a.kind === "WAIT" ? a.source : a.kind === "STOP" ? a.reason : undefined;
    const task = actionTask(a);
    d = {
      kind: a.kind,
      label: [a.kind, task ?? detail].filter(Boolean).join(" "),
      task: task ?? undefined,
      fingerprint: JSON.stringify([a.kind, task ?? null, detail ?? null, a.commands]),
    };
  }
  const actionable = d.kind !== "WAIT" && d.kind !== "STOP";
  const can = !CAN_NOT.has(d.kind);

  const started = await updateStall(
    deps,
    session,
    {
      at: c.at,
      events: c.events,
      mine,
      opened: c.result.stallsOpened,
      closed: c.result.stallsClosed,
    },
    can,
    d.open,
  );

  if (!actionable) {
    delete c.unknown[session];
    return { session, decision: d.label, outcome: "not_actionable" };
  }

  let state: RuntimeState;
  try {
    state = await deps.notifier.state(rec.handle);
  } catch {
    state = "unknown";
  }
  if (state === "unknown") {
    const n = (c.unknown[session] ?? 0) + 1;
    c.unknown[session] = n;
    if (n >= c.limit) {
      c.result.needsReport.push({ session, reason: "state_unknown", ticks: n });
    }
    await labelUnknownScreen(deps, session, n);
    return { session, decision: d.label, state, outcome: "state_unknown", detail: `${n} in a row` };
  }
  delete c.unknown[session];
  if (state !== "idle") return { session, decision: d.label, state, outcome: "not_idle" };

  // One notify per distinct pending decision; any completed action changes the key.
  const done = mine.filter((a) => a.done_at).length;
  // A new comment on the decision's task changes the key too (bt-1up): the idle worker is told
  // once more. A comment on another held task is not news for this decision.
  const key = await textHash(
    `${d.fingerprint}|done=${done}${commentsKey(view.tasks.filter((t) => t.id === d.task))}`,
  );
  const last = lastNotify(c.events, session);
  let retry = 0;
  if (last?.decision_key === key) {
    // The same decision is still pending. Repeat the notify only when the last one is older than
    // the retry window and did not lead to a started action: a stall is still open, or no action
    // was issued since it. At most `maxNotifyRetries` repeats per decision.
    const sent = c.events.filter((e) =>
      e.type === "delivery" && e.session === session && e.channel === "notify" &&
      e.decision_key === key
    ).length;
    const unanswered = !started && (!!openStall(c.events, session) ||
      !mine.some((a) =>
        ms(a.issued_at) > ms(last.delivered_at)
      ));
    const due = ms(c.at) - ms(last.delivered_at) >= (deps.notifyRetryMs ?? NOTIFY_RETRY_MS);
    if (!(due && unanswered && sent <= (deps.maxNotifyRetries ?? NOTIFY_MAX_RETRIES))) {
      return { session, decision: d.label, state, outcome: "already_notified" };
    }
    retry = sent;
  }

  // delivered_at is taken before the call: the harness writes the prompt into the transcript
  // while `notify` runs, and provenance matches turns at or after delivered_at.
  const deliveredAt = deps.clock().toISOString();
  const r = await deps.notifier.notify(rec.handle);
  if (r !== "delivered") {
    return { session, decision: d.label, state, outcome: "not_delivered", detail: r };
  }
  const ev: Omit<DeliveryEvent, "type"> = {
    id: deps.newId(),
    session,
    channel: "notify",
    text_hash: c.hash,
    delivered_at: deliveredAt,
    decision: d.label,
    decision_key: key,
    input: snapshot(session, view),
  };
  await deps.log.delivery(ev);
  c.events.push({ type: "delivery", ...ev });
  c.result.notified.push(session);
  return {
    session,
    decision: d.label,
    state,
    outcome: "notified",
    detail: retry ? `retry ${retry}` : undefined,
  };
}

/**
 * Jev labels an `unknown` screen FOR THE RECORD ONLY (spec §3.5): at most one L1 `jev` event, and
 * nothing else changes. The label is never read back, so `send` is never issued on it and the
 * unknown handling above is identical with Jev on or off. Any failure is swallowed.
 */
async function labelUnknownScreen(deps: TickDeps, session: string, n: number): Promise<void> {
  if (!deps.jev) return;
  try {
    await decideWithJev(
      { config: deps.jev.config, port: deps.jev.port, log: deps.log, session },
      {
        kind: SCREEN_LABEL_KIND,
        facts: { state: "unknown", consecutive_ticks: String(n) },
        key: await textHash(`${SCREEN_LABEL_KIND}|${session}|${n}`),
      },
    );
  } catch { /* record only: never affects the tick */ }
}

function lastNotify(events: LogEvent[], session: string): DeliveryEvent | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (e.type === "delivery" && e.session === session && e.channel === "notify") return e;
  }
  return undefined;
}
