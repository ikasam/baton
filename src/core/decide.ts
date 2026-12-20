// decide(): the one pure function that chooses the next action (spec §3.2,
// worker order). No I/O, no clock: everything it needs is in the view.

import type { Action, StopReason } from "./actions.ts";
import type { TaskState } from "./task.ts";
import { decideReceive, type ReceiveView } from "../request/receive.ts";
import { decideDispatch } from "../dispatch/decide.ts";
import type { DispatchView } from "../dispatch/types.ts";
import type { DayView } from "../day/state.ts";
import { type EpicFacts, epicVerdict } from "../epic/model.ts";

/** The WAIT source of an orchestrator whose day.json cannot be read (fail closed, with a reason). */
export const DAY_UNREADABLE = "day_state_unreadable";

/** One task of the session, as the store reads it. */
export interface TaskView {
  id: string;
  title: string;
  state: TaskState;
  /** Ids of blockers that are not closed. */
  openBlockers: string[];
  /** Ids of every `blocks` dependency, closed ones included (recovery of a blocked report). */
  allBlockers?: string[];
  /** The beads issue type (`task`, `epic`, ...); absent = not known (never an EPIC). */
  type?: string;
  /**
   * The number of comments on the task, when the store knows it. A new comment is a change the
   * worker has not seen, so `baton tick` notifies an idle worker again (bt-1up).
   */
  commentCount?: number;
  /**
   * The owner's facts about this task when it is an EPIC that is started and held (src/epic/facts.ts
   * `attachEpicFacts`): its children and their PRs. `null` = they could not be read; absent on an
   * EPIC = never read. Both are unknown: the EPIC is then held, never planned or closed.
   */
  epic?: EpicFacts | null;
}

export interface WorkerView {
  /** The acting session's name; used in printed command lines. */
  session: string;
  /**
   * The session's own tasks: assigned to it, or PARKED for it (assignee cleared by its `defer`,
   * `wake_to` = the session; see `isParked`). A parked task is held (a wake source) but never a CAN
   * action.
   */
  tasks: TaskView[];
  /** Active lifecycle stop record kind, if any (step 0). */
  lifecycleStop?: StopReason;
  /** The id of that record's instance (a STOP carries it as `input.record`; spec Appendix A E2). */
  lifecycleRecord?: string;
  /**
   * The worker's context evidence (src/day/worker_context.ts): `near` only with fresh evidence that
   * auto-compaction is near; absent or `unknown` (missing, stale, malformed) never gives reason 2.
   */
  context?: "near" | "far" | "unknown";
}

export type Role = "worker";

/** What the orchestrator role sees in this build: RECEIVE (child 4) and DISPATCH (child 5). */
export interface OrchestratorView {
  receive: ReceiveView;
  /** Active lifecycle stop record kind, if any (step 0). */
  lifecycleStop?: StopReason;
  /**
   * The day machine (src/day/state.ts `dayView`), absent = idle (running, away, off, no machine):
   * a step to RUN (the day end E-steps, the day start / return S-steps), an allowed rollover (a
   * ROLLOVER), an E3 / failed-step WAIT, or an unreadable day.json (a WAIT with its reason).
   * It outranks the stop: under its own `day_end` record the orchestrator still gets E2-E8.
   */
  day?: DayView;
  /** The dispatch queue, workers, usage and policy; absent = nothing to dispatch. */
  dispatch?: DispatchView;
  /**
   * The decision that awaits RULE_REVIEW (src/core/review.ts): a gate (its id) or an LLM
   * judgment (the id of its `WORK judge` action).
   */
  review?: { gate: string; judge?: undefined } | { judge: string; gate?: undefined };
  /**
   * The scene whose LLM judgment is due (ladder step 3): a `WORK judge` for it. Absent while a
   * review is pending. Outranks an ASK.
   */
  judge?: { scene: string; answers: string[] };
  /**
   * The `other` turn that needs an ASK (a precedent miss, or an ASK already issued and still
   * open). Absent while a review is pending: no new ladder decision starts then.
   */
  ask?: { turn: string };
  /** The first open gate (it waits for the user): the WAIT source when nothing else is actionable. */
  openGate?: string;
  /**
   * The L6 sessions (id, role, state), for RETIRE: a worker at `rollover_requested` or `retiring`
   * (a half-done retire) is retired before any ladder or dispatch decision. Absent = none.
   */
  sessions?: { id: string; role: string; state: string; stopFailures?: number }[];
}

/** A retire whose stop failed this many times is stuck: it no longer holds the queue (a human's). */
export const RETIRE_STUCK_FAILURES = 3;

const retirable = (s: NonNullable<OrchestratorView["sessions"]>[number]) =>
  s.role === "worker" && (s.state === "rollover_requested" || s.state === "retiring");

/** The retirable workers whose retire is stuck (>= RETIRE_STUCK_FAILURES recorded failed stops). */
export function stuckRetires(sessions: OrchestratorView["sessions"]): string[] {
  return (sessions ?? [])
    .filter((s) => retirable(s) && (s.stopFailures ?? 0) >= RETIRE_STUCK_FAILURES)
    .map((s) => s.id)
    .sort();
}

/**
 * The worker the orchestrator retires next: requested a rollover, or a retire left half done. A
 * stuck one is skipped (one failing stop must not starve everything behind it); when only stuck
 * ones remain there is no target.
 */
export function retireTarget(sessions: OrchestratorView["sessions"]): string | undefined {
  return (sessions ?? [])
    .filter((s) => retirable(s) && (s.stopFailures ?? 0) < RETIRE_STUCK_FAILURES)
    .map((s) => s.id)
    .sort()[0];
}

/**
 * Orchestrator order: RECEIVE for the first human turn that no action references (spec §3.3 hook
 * point, before the stop); then the day machine's step (a RUN, or the WAIT that names why it cannot
 * run now: it outranks the stop so an orchestrator under its own day_end record still gets E2-E8);
 * then the lifecycle stop; then RULE_REVIEW of a decided gate or LLM
 * judgment; then the JUDGE of a scene (a `WORK judge`); then ASK for an `other` turn or a scene
 * routed to the gate (ladder decisions: never while a review is pending, which the caller
 * enforces by not passing `judge` or `ask`); then DISPATCH (or the WAIT that says why work is held
 * back); otherwise WAIT, naming the open gate when one waits for the user.
 */
export function decideOrchestrator(view: OrchestratorView): Action {
  // Orchestrator only: RECEIVE precedes the stop (spec §3.3 hook point), or the user's `return`
  // turn could never be received and `away` never released. The worker order is unchanged.
  const receive = decideReceive(view.receive);
  if (receive) return receive;
  // The day machine: any phase that is not running / away / off is THE action (a RUN of the step,
  // or the WAIT that names why it cannot run now). It is decided before the stop, or E1 would
  // write the orchestrator's own record and wedge the machine with a STOP.
  if (view.day?.kind === "step") {
    return {
      kind: "RUN",
      task: `day:${view.day.step}`,
      commands: [view.day.command],
      accepts: ["ok", "failed"],
    };
  }
  // The allowed mid-day orchestrator rollover (spec 3.2): the fixed lines of the port's
  // `orch_rollover_done`, then the turn ends. R12's spacing and daily limit do not apply (O2).
  if (view.day?.kind === "rollover") {
    return { kind: "ROLLOVER", commands: [view.day.command], accepts: ["ok", "failed"] };
  }
  if (view.day?.kind === "wait") {
    return { kind: "WAIT", source: view.day.source, commands: [], accepts: ["none"] };
  }
  if (view.day?.kind === "unreadable") {
    return { kind: "WAIT", source: DAY_UNREADABLE, commands: [], accepts: ["none"] };
  }
  if (view.lifecycleStop) {
    return { kind: "STOP", reason: view.lifecycleStop, commands: [], accepts: ["none"] };
  }
  // Deterministic cleanup of a worker that asked to roll over: before any judgment or dispatch.
  const retire = retireTarget(view.sessions);
  if (retire !== undefined) {
    return {
      kind: "RETIRE",
      target: retire,
      commands: [`baton session retire ${retire}`],
      accepts: ["ok", "failed"],
    };
  }
  if (view.review) {
    return view.review.judge !== undefined
      ? {
        kind: "RULE_REVIEW",
        target: view.review.judge,
        judge: true,
        commands: [],
        accepts: ["rule", "no_rule"],
      }
      : {
        kind: "RULE_REVIEW",
        target: view.review.gate!,
        commands: [],
        accepts: ["rule", "no_rule"],
      };
  }
  if (view.judge) {
    return {
      kind: "WORK",
      task: view.judge.scene,
      judge: true,
      commands: [],
      accepts: [...view.judge.answers, "none_of_these"],
    };
  }
  if (view.ask) {
    return { kind: "ASK", target: view.ask.turn, commands: [], accepts: ["filled"] };
  }
  const dispatch = view.dispatch ? decideDispatch(view.dispatch) : null;
  if (dispatch) return dispatch;
  return {
    kind: "WAIT",
    source: view.openGate ? `gate:${view.openGate}` : "none",
    commands: [],
    accepts: ["none"],
  };
}

/**
 * A task its owner parked with `defer` (an EPIC too): the assignee is cleared and `wake_to` names the
 * session (AgentA in a session's own view). Not closed. It belongs to the session, a wake source
 * (spec reason 1: no CAN, no wait target, no assigned task), but it is not actionable until woken.
 */
export const isParked = (t: TaskView): boolean =>
  t.state.status !== "Closed" && t.state.assignee === "NoOne" && t.state.wake_to === "AgentA";

/** The worker's rollover line: fixed, no judgment; `baton worker rollover` re-verifies the premise. */
function rolloverAction(session: string, reason: 1 | 2): Action {
  return {
    kind: "ROLLOVER",
    reason,
    commands: [`baton worker rollover --session ${session} --reason ${reason}`],
    accepts: ["ok", "failed"],
  };
}

const byId = (a: TaskView, b: TaskView) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/**
 * Worker order (spec §3.2; an owned EPIC's PLAN / CLOSE_EPIC are CAN actions, §3.3): 0 lifecycle
 * stop; 1 a CAN action; 2 context near -> ROLLOVER
 * reason 2; 3 nothing held -> ROLLOVER reason 1; 4 otherwise WAIT.
 * Among CAN actions in_progress comes first (finish started work), then
 * unblocking, then starting; ties by task id.
 */
export function decide(role: Role, view: WorkerView): Action {
  if (role !== "worker") throw new Error(`unsupported role: ${role}`);

  if (view.lifecycleStop) {
    return { kind: "STOP", reason: view.lifecycleStop, commands: [], accepts: ["none"] };
  }

  const open = view.tasks.filter((t) => t.state.status !== "Closed").sort(byId);
  // a parked task is held but never a CAN action (a Deferred one waits for its date; an Open or
  // Blocked one with `wake_to` waits for its owner's `undefer`)
  const can = open.filter((t) => !isParked(t));
  const noBlocker = (t: TaskView) => t.openBlockers.length === 0 && !t.state.open_blocker;

  // Started work, in id order. An owned EPIC is not WORK: its action is computed (PLAN with no
  // children, CLOSE_EPIC when every child is closed and every child PR merged); otherwise it is only
  // held (its wait source is an open child or a PR), and never rolled over while that is unknown.
  let epicWait: string | undefined;
  let epicUnknown: string | undefined;
  for (const t of can) {
    if (t.state.status !== "InProgress" || !noBlocker(t)) continue;
    if (t.type !== "epic") {
      return {
        kind: "WORK",
        task: t.id,
        commands: [],
        accepts: ["done", "blocked:<task>", "question"],
      };
    }
    const v = epicVerdict(t.id, t.epic);
    if (v.kind === "plan") {
      return { kind: "PLAN", target: t.id, commands: [], accepts: ["filled"] };
    }
    if (v.kind === "close") {
      return {
        kind: "CLOSE_EPIC",
        target: t.id,
        commands: [`baton epic close ${t.id} --session ${view.session}`],
        accepts: ["ok", "failed"],
      };
    }
    if (!t.epic) epicUnknown ??= v.source;
    else epicWait ??= v.source;
  }

  const unblock = can.find((t) => t.state.status === "Blocked" && noBlocker(t));
  if (unblock) {
    return {
      kind: "RUN",
      task: unblock.id,
      commands: [`baton task unblock ${unblock.id} --session ${view.session}`],
      accepts: ["ok", "failed"],
    };
  }

  const start = can.find((t) => t.state.status === "Hooked" && noBlocker(t));
  if (start) {
    return {
      kind: "RUN",
      task: start.id,
      commands: [`baton task start ${start.id} --session ${view.session}`],
      accepts: ["ok", "failed"],
    };
  }

  // An owner that holds nothing but EPICs takes the next startable child its PLAN made (the first
  // by id): the owner works through its own children, so no orchestrator DISPATCH is needed and
  // none is counted against the EPIC (R11 (3); bt-rcq.42). Taken, the child is Hooked and the
  // `start` above returns on the next call.
  if (open.every((t) => t.type === "epic")) {
    for (const t of can) {
      if (t.type !== "epic" || t.state.status !== "InProgress" || !noBlocker(t)) continue;
      const next = t.epic?.children.filter((k) => k.claimable)
        .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))[0];
      if (next) {
        return {
          kind: "RUN",
          task: next.id,
          commands: [`baton task take ${next.id} --session ${view.session}`],
          accepts: ["ok", "failed"],
        };
      }
    }
  }

  // No CAN action. The rollover predicate (spec §3.2 steps 2-3; the model's `dec`): step 2, the
  // context is provably near (unknown never is); step 3, nothing is held (no open task of the
  // session at all, a parked one included: any left is blocked, deferred or waiting, and is a wake
  // source).
  // An EPIC whose children could not be read may have a PLAN or a CLOSE_EPIC due: never roll over.
  if (epicUnknown !== undefined) {
    return { kind: "WAIT", source: epicUnknown, commands: [], accepts: ["none"] };
  }
  if (view.context === "near") return rolloverAction(view.session, 2);
  if (open.length === 0) return rolloverAction(view.session, 1);
  const blocked = open.find((t) => t.openBlockers.length > 0);
  if (blocked) {
    return {
      kind: "WAIT",
      source: `task:${blocked.openBlockers[0]}`,
      commands: [],
      accepts: ["none"],
    };
  }
  return { kind: "WAIT", source: epicWait ?? "none", commands: [], accepts: ["none"] };
}
