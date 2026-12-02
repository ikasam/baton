// decide(): the one pure function that chooses the next action (spec §3.2,
// worker order). No I/O, no clock: everything it needs is in the view.

import type { Action, StopReason } from "./actions.ts";
import type { TaskState } from "./task.ts";
import { decideReceive, type ReceiveView } from "../request/receive.ts";
import { decideDispatch } from "../dispatch/decide.ts";
import type { DispatchView } from "../dispatch/types.ts";
import type { DayView } from "../day/state.ts";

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
}

export interface WorkerView {
  /** The acting session's name; used in printed command lines. */
  session: string;
  /** The session's own tasks (assignee = the session). */
  tasks: TaskView[];
  /** Active lifecycle stop record kind, if any (step 0). */
  lifecycleStop?: StopReason;
  /** The id of that record's instance (a STOP carries it as `input.record`; spec Appendix A E2). */
  lifecycleRecord?: string;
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

const byId = (a: TaskView, b: TaskView) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/**
 * Worker order (spec §3.2): 0 lifecycle stop; 1 a CAN action; otherwise WAIT.
 * Among CAN actions in_progress comes first (finish started work), then
 * unblocking, then starting; ties by task id. Steps 2-3 (rollover) belong to
 * child 8.
 */
export function decide(role: Role, view: WorkerView): Action {
  if (role !== "worker") throw new Error(`unsupported role: ${role}`);

  if (view.lifecycleStop) {
    return { kind: "STOP", reason: view.lifecycleStop, commands: [], accepts: ["none"] };
  }

  const open = view.tasks.filter((t) => t.state.status !== "Closed").sort(byId);
  const noBlocker = (t: TaskView) => t.openBlockers.length === 0 && !t.state.open_blocker;

  const inProgress = open.find((t) => t.state.status === "InProgress" && noBlocker(t));
  if (inProgress) {
    return {
      kind: "WORK",
      task: inProgress.id,
      commands: [],
      accepts: ["done", "blocked:<task>", "question"],
    };
  }

  const unblock = open.find((t) => t.state.status === "Blocked" && noBlocker(t));
  if (unblock) {
    return {
      kind: "RUN",
      task: unblock.id,
      commands: [`baton task unblock ${unblock.id} --session ${view.session}`],
      accepts: ["ok", "failed"],
    };
  }

  const start = open.find((t) => t.state.status === "Hooked" && noBlocker(t));
  if (start) {
    return {
      kind: "RUN",
      task: start.id,
      commands: [`baton task start ${start.id} --session ${view.session}`],
      accepts: ["ok", "failed"],
    };
  }

  // No CAN action. TODO(child 8): worker rollover predicate (steps 2-3) goes here.
  const blocked = open.find((t) => t.openBlockers.length > 0);
  if (blocked) {
    return {
      kind: "WAIT",
      source: `task:${blocked.openBlockers[0]}`,
      commands: [],
      accepts: ["none"],
    };
  }
  return { kind: "WAIT", source: "none", commands: [], accepts: ["none"] };
}
