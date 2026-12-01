// Task store port (spec §3.1). The store is built for ONE acting session: in
// the model's terms that session is AgentA, any other worker is AgentB, the
// human is User, an orchestrator is Orch and an unassigned task is NoOne.

import type { TaskView } from "../core/decide.ts";
import type { TaskAction } from "../core/task.ts";

export type { TaskView };

export interface ApplyOptions {
  /** The task id that blocks, for a `block` action. */
  blocker?: string;
  /** Defer-until date (RFC 3339 or a bd relative form) for a `defer` action. */
  deferUntil?: string;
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
  /** Tasks assigned to the acting session that are not closed. */
  listSessionTasks(): Promise<TaskView[]>;
  /** Any task by id, or null when it does not exist. */
  getTask(id: string): Promise<TaskView | null>;
  /**
   * Apply a model action: compute it with `applyTask`, write it with
   * compare-and-set guards, re-read and verify the invariants.
   */
  apply(id: string, action: TaskAction, opts?: ApplyOptions): Promise<ApplyOutcome>;
}
