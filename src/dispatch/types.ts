// Types of the orchestrator's dispatch decision (spec §3.2-§3.4). No I/O here.

import type { Status } from "../core/task.ts";

/** Who holds a task, from the point of view of dispatch (the store names it, never the agent). */
export type Holder = "none" | "user" | "orchestrator" | "worker";

/** One ancestor of a task (parent first), as far as dispatch eligibility and throttling need. */
export interface AncestorInfo {
  id: string;
  /** The beads issue type (`epic`, `task`, `gate`, ...). */
  type: string;
  status: Status;
  holder: Holder;
  /** The raw assignee name ("" when unassigned). */
  assignee: string;
  labels: string[];
  /**
   * Who the task is parked for (`wake_to`, assignee cleared by a defer), or `none`. A parked EPIC
   * still belongs to that holder, so its children are not dispatched around it. Absent = `none`.
   */
  wakeHolder?: Holder;
  /** True when the task is linked to a request (`request_ref`): it carries a user request out. */
  requestLinked?: boolean;
}

/** A task as the dispatch decision and `baton dispatch` read it. */
export interface DispatchTask {
  id: string;
  title: string;
  type: string;
  status: Status;
  holder: Holder;
  /** The raw assignee name ("" when unassigned). */
  assignee: string;
  labels: string[];
  /**
   * The beads priority (0 = highest ... 4), which orders the dispatch queue. Absent when it could
   * not be read: the decision then counts it as beads' default, 2.
   */
  priority?: number;
  /** Ids of blockers that are not closed. */
  openBlockers: string[];
  /** Parent first, then its parent, and so on. */
  chain: AncestorInfo[];
  /**
   * True for a child that a PLAN action created (EPIC ownership): the owner planned it for others,
   * so it is dispatched even though a worker holds its EPIC. Absent = false.
   */
  planned?: boolean;
  /** True when the task is linked to a request (`request_ref`), see AncestorInfo. */
  requestLinked?: boolean;
}

/** A worker session of L6 with what the decision needs of it. */
export interface WorkerSlot {
  id: string;
  /** The runtime state, or `stopped` when L6 says the session was stopped or retired. */
  runtime:
    | "absent"
    | "starting"
    | "idle"
    | "working"
    | "dialog"
    | "exited"
    | "unknown"
    | "stopped";
  /** Tasks assigned to the session that are not closed. */
  activeTasks: number;
  /**
   * True when the session holds work and every task it holds is `Blocked` (bt-0nv): it is waiting
   * on a blocker, so it does not count against `maxWorkers`. Otherwise a blocker that needs a new
   * worker could never be dispatched under `maxWorkers` 1. Never true for an unreadable session.
   */
  blockedOnly?: boolean;
  /**
   * True when L6 says the session is `planned`: it was created but its bootstrap prompt was not
   * delivered. It is reused only through the `--create` line, which re-delivers the prompt.
   */
  promptPending?: boolean;
}

/** The usage reading (`usage.json`); `unknown` never throttles. */
export type UsageReading =
  | { known: true; weekShare: number; fiveHourShare: number; observedAt: string }
  | { known: false; reason: string };

export interface DispatchPolicy {
  /** Most worker sessions alive at once. */
  maxWorkers: number;
  /** Model of a new worker when no label of the task is in `modelByLabel`. */
  defaultModel: string;
  /** Task label -> model. The first label (sorted) found in the table wins. */
  modelByLabel: Record<string, string>;
  /** R11(3): dispatches per counting EPIC, over its whole life (a container EPIC: per window). */
  epicLimit: number;
  /** The sliding window (ms) over which a container EPIC's dispatches are counted. */
  epicWindowMs: number;
  /**
   * EPICs that are only bins for tasks, not given to a worker: they are limited per window instead
   * of over their life. One a worker ever held is treated as not listed. Unset = none.
   */
  containerEpics?: string[];
  /**
   * Five-hour usage share at or above which non-user dispatch is withheld. This is a baton
   * setting, NOT a number from the spec (the spec fixes only the weekly 90%, R7); override it in
   * `dispatch-policy.json`.
   */
  fiveHourLimit: number;
  /** Working directory of a new worker session. */
  cwd?: string;
  /**
   * The runtime workspace (by label) a new worker session is created in. Unset = the runtime's
   * default, which is the workspace of the orchestrator that runs the dispatch; set it so workers
   * start in their project's workspace, not the orchestrator's.
   */
  workspace?: string;
  /**
   * The pilot scope (spec §6 step 3): only tasks carrying this label are dispatched. A task without
   * it is out of range for dispatch, tick and notify. Unset (the default) = no scope.
   */
  scopeLabel?: string;
}

/** A `scopeLabel` that is set but not a plain label: no task carries it (fail closed). */
export const INVALID_SCOPE_LABEL = "\u0000";

/** A plain label: letters, digits, `.`, `_`, `:`, `-`; at most 64 characters. */
export const SCOPE_LABEL = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;

/** Documented defaults; `dispatch-policy.json` in the state dir overrides any field. */
export const DEFAULT_DISPATCH_POLICY: DispatchPolicy = {
  maxWorkers: 2,
  defaultModel: "sonnet",
  modelByLabel: { "model:opus": "opus", "model:sonnet": "sonnet", "model:haiku": "haiku" },
  epicLimit: 3,
  epicWindowMs: 24 * 3_600_000,
  fiveHourLimit: 0.95,
};

export interface DispatchView {
  /** The dispatch queue candidates: unassigned open tasks as the store lists them. */
  queue: DispatchTask[];
  workers: WorkerSlot[];
  usage: UsageReading;
  policy: DispatchPolicy;
  /**
   * Dispatches recorded in L1 that count against the limit, per EPIC id (R11(3)): over the EPIC's
   * whole life, or within the policy window for one in `containerEpics`.
   */
  epicDispatches: Record<string, number>;
  /** When the oldest counted dispatch of a container EPIC leaves the window (ISO), per EPIC id. */
  epicResetAt?: Record<string, string>;
  /** Dispatches over the whole life, per EPIC id. Absent = same as `epicDispatches`. */
  epicLifetime?: Record<string, number>;
  /** The policy's container EPICs that no worker ever held. */
  containerEpics?: string[];
  /** The EPICs a worker ever held: a task counts against the topmost one above it. */
  heldEpics?: string[];
  /**
   * For a queued EPIC no worker ever held: the lifetime count that applies once dispatching it gives
   * it to a worker (the child EPICs under it then count against it).
   */
  epicIfDispatched?: Record<string, { epic: string; count: number }>;
}

/** The WAIT sources dispatch can return; each is a reason, never a silent drop. */
export const WAIT_EPIC_LIMIT = "epic_dispatch_limit";
export const WAIT_USAGE_THROTTLED = "usage_throttled";
export const WAIT_NO_CAPACITY = "no_capacity";
export const WAIT_NO_CWD = "no_worker_cwd";
/** The dispatch view could not be loaded (a store outage): `next` degrades to WAIT, never fails. */
export const WAIT_DISPATCH_UNAVAILABLE = "dispatch_unavailable";
export const DISPATCH_WAIT_REASONS: readonly string[] = [
  WAIT_DISPATCH_UNAVAILABLE,
  WAIT_EPIC_LIMIT,
  WAIT_USAGE_THROTTLED,
  WAIT_NO_CAPACITY,
  WAIT_NO_CWD,
];
