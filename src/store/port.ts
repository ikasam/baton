// Task store port (spec §3.1). The store is built for ONE acting session: in
// the model's terms that session is AgentA, any other worker is AgentB, the
// human is User, an orchestrator is Orch and an unassigned task is NoOne.

import type { TaskView } from "../core/decide.ts";
import type { TaskAction } from "../core/task.ts";
import type { DispatchTask } from "../dispatch/types.ts";

export type { DispatchTask, TaskView };

export interface ApplyOptions {
  /** The task id that blocks, for a `block` action. */
  blocker?: string;
  /** Defer-until date (RFC 3339 or a bd relative form) for a `defer` action. */
  deferUntil?: string;
  /**
   * The assignee the caller read (`""` = nobody): the write is refused as `stale` when the task
   * is held by someone else now. For `release` / `takeback`, which act on a named holder.
   */
  expectAssignee?: string;
}

export type ApplyOutcome =
  | { ok: true; view: TaskView }
  /** `stale`: another actor changed the task between our read and write. */
  | { ok: false; reason: string; stale?: boolean };

/** Raised when a store write leaves the task violating the model; fail closed. */
export class InvariantError extends Error {
  constructor(public readonly taskId: string, public readonly violated: string[], detail: string) {
    super(
      `task ${taskId} violates ${violated.join(",") || "expected state"} after write: ${detail}`,
    );
    this.name = "InvariantError";
  }
}

export interface TaskStore {
  /**
   * Tasks held by the acting session that are not closed: assigned to it, plus the tasks PARKED
   * for it (its `defer` cleared the assignee and set `wake_to` to the session; `isParked`). A
   * parked task is a wake source the session still owns, never an actionable one.
   */
  listSessionTasks(): Promise<TaskView[]>;
  /** Any task by id, or null when it does not exist. */
  getTask(id: string): Promise<TaskView | null>;
  /**
   * Apply a model action: compute it with `applyTask`, write it with
   * compare-and-set guards, re-read and verify the invariants.
   */
  apply(id: string, action: TaskAction, opts?: ApplyOptions): Promise<ApplyOutcome>;
  /**
   * The orchestrator's read side (child 5): open tasks nobody holds, with labels, type and
   * ancestors. Optional so stores that only serve the worker flow need not implement it.
   */
  listUnassignedOpen?(): Promise<DispatchTask[]>;
  /** Any task with its labels, type and ancestors, or null when it does not exist. */
  getDispatchTask?(id: string): Promise<DispatchTask | null>;
  /**
   * The tasks that depend on `id` (`type` "blocks": `id` blocks them), or null when `id` does
   * not exist. Used to find the sessions whose input a write to `id` changes.
   */
  getDependents?(id: string): Promise<Dependent[] | null>;
  /**
   * The direct children of an EPIC, closed ones included (EPIC ownership: PLAN, CLOSE_EPIC), or
   * null when the epic does not exist. Optional: a store that cannot list them makes the owner's
   * EPIC unknown, never planned or closed.
   */
  listChildren?(epic: string): Promise<ChildInfo[] | null>;
  /**
   * Create one child of `epic` (`bd create --parent`): status open, nobody assigned, the plan mark
   * in its metadata. Returns the new id; reads it back and refuses a child that is not that.
   */
  createChild?(epic: string, spec: ChildSpec): Promise<string>;
  /** Make `blocker` block `child` (`bd dep add`); idempotent for an existing dependency. */
  addBlocker?(child: string, blocker: string): Promise<void>;
  /**
   * Make a child of a complete plan dispatchable (sets the `baton_plan` mark; `createChild` leaves
   * only a pending mark, which does not). Idempotent.
   */
  markPlanned?(id: string, mark: string): Promise<void>;
}

/** One child of an EPIC as the store reads it. */
export interface ChildInfo {
  id: string;
  /** The raw beads status. */
  status: string;
  closed: boolean;
  /** The child's `external_ref`, when it has one. */
  externalRef?: string;
  /** The plan mark (`<plan hash>:<index>`) of a child a PLAN created, pending or committed. */
  plan?: string;
  /** True once the plan was committed (the child is dispatchable); false while it is pending. */
  planned?: boolean;
  /** Ids of every `blocks` dependency, closed ones included. */
  blockers: string[];
  /** The raw assignee ("" or absent = unassigned). */
  assignee?: string;
  /** The task's labels (the owner's take checks the pilot scope and `needs-reply`). */
  labels?: string[];
}

export interface ChildSpec {
  title: string;
  description: string;
  labels?: string[];
  /** The plan mark written to the child's metadata as PENDING (not dispatchable until markPlanned). */
  plan: string;
}

export interface Dependent {
  id: string;
  /** The raw beads status of the dependent. */
  status: string;
  /** The dependency type: `blocks`, `parent-child`, ... */
  type: string;
}
