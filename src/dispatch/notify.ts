// Notify-and-pull (spec §3.1): a baton write that changes another session's input notifies the
// OWNER session of the affected target, best-effort, once per write, with the fixed prompt
// `run baton next` and NO content; the session pulls with `baton next`. The notify is sent only
// when the owner's decision is actionable (never for WAIT or STOP), so a notify is never an empty
// wake-up (R14), and only to an idle session; otherwise it is logged as skipped and left for
// `baton tick`. No resident watcher.

import { type Action } from "../core/actions.ts";
import { decide, type TaskView, type WorkerView } from "../core/decide.ts";
import { textHash } from "../audit/hash.ts";
import type { ActionLog, Clock, DeliveryEvent } from "../log/actions.ts";
import { isGoneState, type SessionRecord } from "../log/sessions.ts";
import { NOTIFY_PROMPT, type RuntimeAdapter } from "../runtime/port.ts";
import type { StopReason } from "../core/actions.ts";
import type { TaskStore } from "../store/port.ts";
import { actionTask, isRedecidedKind, openActionHolds, stillDecided } from "../tick/premise.ts";
import { CAN_NOT, isTurnEndKind, updateStall } from "../tick/stall.ts";
import { NOTIFY_MAX_RETRIES, NOTIFY_RETRY_MS, readContextOf, snapshot } from "../tick/tick.ts";

export interface NotifyDeps {
  runtime: Pick<RuntimeAdapter, "notify" | "state"> | undefined;
  log: ActionLog;
  newId(): string;
  clock: Clock;
  /** Retry window and cap of an orchestrator's notify (defaults: the tick's). */
  notifyRetryMs?: number;
  maxNotifyRetries?: number;
}

export type NotifyOutcome =
  | { outcome: "notified" }
  | { outcome: "already_notified" }
  | { outcome: "skipped"; detail: string }
  | { outcome: "failed"; detail: string };

/** What the owner would be told to pull: the decision, its idempotence key and input snapshot. */
export interface OwnerDecision {
  actionable: boolean;
  /** The decision's kind, when the computation knows it (the orchestrator's stall bookkeeping). */
  kind?: string;
  label: string;
  key: string;
  input: unknown;
}

/** One notify to `rec` for `decision`. Logs a `delivery` event on success, an `exec` otherwise. */
export async function notifySession(
  deps: NotifyDeps,
  rec: SessionRecord,
  decision: OwnerDecision,
  /** False for the periodic pass, which would log the same busy session on every tick. */
  logSkips = true,
): Promise<NotifyOutcome> {
  const skip = async (detail: string, failed = false): Promise<NotifyOutcome> => {
    // Best effort: a failed or skipped notify is recorded and left for the next tick.
    try {
      if (failed || logSkips) {
        await deps.log.exec({
          id: null,
          session: rec.id,
          command: `notify ${rec.id}`,
          ok: false,
          detail,
        });
      }
    } catch { /* recording must not break the write that triggered the notify */ }
    return failed ? { outcome: "failed", detail } : { outcome: "skipped", detail };
  };
  if (!decision.actionable) return { outcome: "skipped", detail: "decision is not actionable" };
  // A stopped, retired or retiring session is never woken, whatever path asks (a recovery retry
  // of a dispatch included): its lifecycle state is an instruction, not a runtime fact.
  // One exception: a `rollover_requested` worker still takes the day end's / away's lifecycle STOP
  // notify (E2), or the shutdown could never advance past E2 (the retire is not what it waits for).
  const lifecycleStop = rec.state === "rollover_requested" && decision.label.startsWith("STOP ");
  if (isGoneState(rec.state) && !lifecycleStop) {
    return { outcome: "skipped", detail: `session is ${rec.state}` };
  }
  if (!deps.runtime) return await skip("no runtime adapter");
  // A session registered by the day start itself (no adapter handle: baton did not create it)
  // cannot be woken through the adapter: baton never notifies a handle it does not own.
  if (!rec.handle) return { outcome: "skipped", detail: "no runtime handle (self-registered)" };
  const events = await deps.log.events();
  const prior = events.filter((e): e is DeliveryEvent =>
    e.type === "delivery" && e.session === rec.id && e.channel === "notify" &&
    e.decision_key === decision.key
  );
  if (prior.length > 0) {
    // A worker's notify is repeated by `baton tick`. The orchestrator is not ticked as a worker,
    // so an actionable DISPATCH that stays unanswered is re-notified here with the same bounded
    // retry (window, cap): no action of the session was started since the last notify.
    if (rec.role !== "orchestrator") return { outcome: "already_notified" };
    const lastAt = Date.parse(prior[prior.length - 1].delivered_at);
    const due = deps.clock().getTime() - lastAt >= (deps.notifyRetryMs ?? NOTIFY_RETRY_MS);
    const answered = [...(await deps.log.actions()).values()].some((a) =>
      a.session === rec.id && a.started_at !== undefined && Date.parse(a.started_at) > lastAt
    );
    if (!(due && !answered && prior.length <= (deps.maxNotifyRetries ?? NOTIFY_MAX_RETRIES))) {
      return { outcome: "already_notified" };
    }
  }
  let state;
  try {
    state = await deps.runtime.state(rec.handle);
  } catch (e) {
    return await skip(`state failed: ${msg(e)}`, true);
  }
  if (state !== "idle") return await skip(`session is ${state}; left for the next tick`);
  // delivered_at is taken before the call: provenance matches turns at or after it.
  const deliveredAt = deps.clock().toISOString();
  let r;
  try {
    r = await deps.runtime.notify(rec.handle);
  } catch (e) {
    return await skip(`notify failed: ${msg(e)}`, true);
  }
  if (r !== "delivered") return await skip(`notify result ${r}; left for the next tick`, true);
  await deps.log.delivery({
    id: deps.newId(),
    session: rec.id,
    channel: "notify",
    text_hash: await textHash(NOTIFY_PROMPT),
    delivered_at: deliveredAt,
    decision: decision.label,
    decision_key: decision.key,
    input: decision.input,
  });
  return { outcome: "notified" };
}

const msg = (e: unknown) => e instanceof Error ? e.message : String(e);

/** A stopped, rollover-requested, retiring or retired session has nobody to wake. */
const isGone = (rec: SessionRecord) => isGoneState(rec.state);

export interface WorkerDecisionDeps {
  log: ActionLog;
  makeStore(session: string): TaskStore;
  readStop(): Promise<StopReason | undefined>;
  /** The record instance id of the active day_end / away stop (in the input snapshot). */
  readRecord?(): Promise<string | undefined>;
  /** The session's context evidence (`near` / `far` / `unknown`); omitted = not read. */
  readContext?(session: string): Promise<"near" | "far" | "unknown">;
  /** Attaches the facts of each started EPIC to the tasks (as `next` reads them); omitted = none. */
  attachEpics?(session: string, tasks: TaskView[]): Promise<TaskView[]>;
}

/**
 * What `baton tick` would compute for a worker session (the same fingerprint, done count and
 * input snapshot), so a notify sent here and the tick's notify of the same decision share one
 * key and the tick does not repeat it.
 */
export async function workerDecision(
  deps: WorkerDecisionDeps,
  session: string,
): Promise<OwnerDecision> {
  const stop = await deps.readStop();
  const listed = stop ? [] : await deps.makeStore(session).listSessionTasks();
  const view: WorkerView = {
    session,
    tasks: deps.attachEpics ? await deps.attachEpics(session, listed) : listed,
    lifecycleStop: stop,
    lifecycleRecord: stop ? await deps.readRecord?.() : undefined,
    context: await readContextOf(deps.readContext, session, stop),
  };
  const mine = [...(await deps.log.actions()).values()].filter((a) => a.session === session);
  let open = stop ? undefined : [...mine].reverse().find((a) => !a.done_at);
  if (open && !(await openActionHolds(open, () => deps.makeStore(session)))) open = undefined;
  // the same revalidation as the tick: an open ROLLOVER, PLAN or CLOSE_EPIC that is no longer the
  // decision is stale
  if (open && isRedecidedKind(open.kind)) {
    if (!stillDecided(open, decide("worker", view))) open = undefined;
  }
  let kind: string, label: string, fingerprint: string;
  if (open && open.kind !== "WAIT" && open.kind !== "STOP") {
    kind = open.kind;
    label = open.task ? `${open.kind} ${open.task}` : open.kind;
    fingerprint = JSON.stringify([
      open.kind,
      open.task ?? null,
      open.detail ?? null,
      open.commands,
    ]);
  } else {
    const a = decide("worker", view);
    const detail = a.kind === "WAIT" ? a.source : a.kind === "STOP" ? a.reason : undefined;
    const task = actionTask(a);
    kind = a.kind;
    label = [a.kind, task ?? detail].filter(Boolean).join(" ");
    fingerprint = JSON.stringify([a.kind, task ?? null, detail ?? null, a.commands]);
  }
  const done = mine.filter((a) => a.done_at).length;
  return {
    actionable: kind !== "WAIT" && kind !== "STOP",
    label,
    key: await textHash(`${fingerprint}|done=${done}`),
    input: snapshot(session, view),
  };
}

/** The decision an orchestrator would pull, from the orchestrator's own `next` computation. */
export async function orchestratorOwnerDecision(
  log: ActionLog,
  session: string,
  compute: (session: string) => Promise<{ action: Action; input: unknown }>,
  /**
   * Gates closed outside baton that have no `gate_closed` event yet (read-only): a RULE_REVIEW is
   * due for each, though only `next` writes the sync. Empty or absent: none known.
   */
  reviewDue?: (session: string) => Promise<string[]>,
): Promise<OwnerDecision> {
  const { action, input } = await compute(session);
  const a = action;
  const due = reviewDue ? [...await reviewDue(session)].sort() : [];
  // The orchestrator is woken for DISPATCH, RULE_REVIEW, ASK and a JUDGE (`WORK judge`; decided
  // read-only: the scenes are not routed here, only predicted). RECEIVE comes from the user's own
  // turn (it is not pushed), and a WAIT or STOP has nothing to pull. A closed gate not yet synced
  // makes a RULE_REVIEW due, which outranks a DISPATCH, an ASK or a WAIT (never RECEIVE or STOP).
  // (An orchestrator's only WORK is a `judge`, a ladder decision: a review outranks it too.)
  const external = due.length > 0 &&
    (a.kind === "DISPATCH" || a.kind === "ASK" || a.kind === "WAIT" || a.kind === "WORK");
  const kind: string = external ? "RULE_REVIEW" : a.kind;
  const target = external
    ? due[0]
    : a.kind === "DISPATCH" || a.kind === "RULE_REVIEW" || a.kind === "ASK"
    ? a.target
    : a.kind === "WORK" || a.kind === "RUN"
    ? a.task
    : a.kind === "RETIRE"
    ? a.target ?? null
    : null;
  // A RUN is a pending day-machine step (src/day/steps.ts): the orchestrator is woken for it, with
  // the step and the record id in the fingerprint (the printed command), so a step change is not an
  // empty wake-up (R14). A day-step WAIT (E3 waits for the tick) is not woken for.
  const actionable = kind === "DISPATCH" || kind === "RULE_REVIEW" || kind === "ASK" ||
    kind === "WORK" || kind === "RUN" || kind === "ROLLOVER" || kind === "RETIRE";
  const fingerprint = JSON.stringify([
    kind,
    target,
    !external && a.kind === "DISPATCH" ? a.to : null,
    external ? [] : a.commands,
  ]);
  const done =
    [...(await log.actions()).values()].filter((x) => x.session === session && x.done_at).length;
  return {
    actionable,
    kind,
    label: actionable && target ? `${kind} ${target}` : kind,
    key: await textHash(`${fingerprint}|done=${done}`),
    input,
  };
}

export interface AffectedDeps extends NotifyDeps, WorkerDecisionDeps {
  sessions: { list(): Promise<SessionRecord[]> };
  /** The orchestrator's `next` decision and input snapshot for a session (cached audit). */
  orchestratorDecision(session: string): Promise<{ action: Action; input: unknown }>;
  /** Gates closed outside baton with no `gate_closed` event yet (read-only); default none. */
  reviewDue?(session: string): Promise<string[]>;
  /** Earliest transcript activity of the session after `since` (R6 stall closure); default none. */
  activityAfter?(session: string, since: string): Promise<string | null>;
}

export interface AffectedResult {
  session: string;
  outcome: NotifyOutcome["outcome"];
  detail?: string;
}

/**
 * After a write that closed, blocked or unblocked `task`: notify the owner sessions whose view
 * it changes. Owners: every registered orchestrator, the worker holding the task, the workers
 * holding a task it blocks, and the worker holding an EPIC above it (each when not the actor).
 * Each owner is notified only when its own decision is actionable (a dependent that still waits
 * is not woken). Never throws: the write already happened.
 */
export async function notifyAffected(
  deps: AffectedDeps,
  task: string,
  actor: string,
): Promise<AffectedResult[]> {
  const out: AffectedResult[] = [];
  try {
    const records = await deps.sessions.list();
    const owners = new Map<string, SessionRecord>();
    for (const r of records) if (r.role === "orchestrator") owners.set(r.id, r);
    const store = deps.makeStore(actor);
    const info = await store.getDispatchTask?.(task);
    const addWorker = (assignee: string) => {
      const rec = records.find((r) => r.id === assignee);
      if (rec) owners.set(rec.id, rec);
    };
    // The owner of the task itself (a handoff or a reply changes what it pulls).
    if (info?.holder === "worker" && info.assignee !== actor) addWorker(info.assignee);
    for (const a of info?.chain ?? []) {
      if (a.type === "epic" && a.holder === "worker" && a.assignee !== actor) addWorker(a.assignee);
    }
    // The owners of the tasks this one blocks: a close or unblock can turn their WAIT into a RUN.
    // Whether they are woken is decided below by their own decision (never an empty wake-up).
    let dependents: Awaited<ReturnType<NonNullable<TaskStore["getDependents"]>>> = null;
    try {
      dependents = (await store.getDependents?.(task)) ?? null;
    } catch { /* the other owners are still notified */ }
    for (const dep of dependents ?? []) {
      if (dep.type !== "blocks") continue;
      try {
        const d = await store.getDispatchTask?.(dep.id);
        if (d?.holder === "worker" && d.assignee !== actor) addWorker(d.assignee);
      } catch { /* an unreadable dependent never stops the other owners */ }
    }
    for (const rec of owners.values()) {
      if (rec.id === actor || isGone(rec)) continue;
      // One owner failing (store, beads or log error) never skips the owners after it.
      try {
        const decision = rec.role === "orchestrator"
          ? await orchestratorOwnerDecision(
            deps.log,
            rec.id,
            deps.orchestratorDecision,
            deps.reviewDue,
          )
          : await workerDecision(deps, rec.id);
        const r = await notifySession(deps, rec, decision);
        out.push({
          session: rec.id,
          outcome: r.outcome,
          detail: "detail" in r ? r.detail : undefined,
        });
      } catch (e) {
        out.push({ session: rec.id, outcome: "failed", detail: msg(e) });
      }
    }
  } catch (e) {
    out.push({ session: actor, outcome: "failed", detail: msg(e) });
  }
  return out;
}

/**
 * Close what an answered action resolved and open a stall for an unanswered CAN action. The stall
 * is open at most once per open action (`openStall`), and `next` closes it the same way. Best
 * effort: bookkeeping never stops the notify.
 */
async function orchestratorStall(deps: AffectedDeps, session: string, kind: string) {
  try {
    const mine = [...(await deps.log.actions()).values()].filter((a) => a.session === session);
    const open = [...mine].reverse().find((a) => !a.done_at && !isTurnEndKind(a.kind));
    await updateStall(
      { log: deps.log, activityAfter: deps.activityAfter ?? (() => Promise.resolve(null)) },
      session,
      { at: deps.clock().toISOString(), events: await deps.log.events(), mine },
      !CAN_NOT.has(kind),
      open,
    );
  } catch { /* the notify must not depend on the bookkeeping */ }
}

/** `baton tick`'s orchestrator pass: notify each registered orchestrator whose decision is DISPATCH, RULE_REVIEW or ASK. */
export async function notifyOrchestrators(deps: AffectedDeps): Promise<AffectedResult[]> {
  const out: AffectedResult[] = [];
  for (const rec of await deps.sessions.list()) {
    if (rec.role !== "orchestrator" || isGone(rec)) continue;
    try {
      const d = await orchestratorOwnerDecision(
        deps.log,
        rec.id,
        deps.orchestratorDecision,
        deps.reviewDue,
      );
      // R6: the orchestrator is not a tick worker, so this pass records its stall origin with the
      // same shared bookkeeping (a CAN action, DISPATCH or RECEIVE, not yet executing).
      await orchestratorStall(deps, rec.id, d.kind ?? "WAIT");
      const r = await notifySession(deps, rec, d, false);
      out.push({
        session: rec.id,
        outcome: r.outcome,
        detail: "detail" in r ? r.detail : undefined,
      });
    } catch (e) {
      out.push({ session: rec.id, outcome: "failed", detail: msg(e) });
    }
  }
  return out;
}
