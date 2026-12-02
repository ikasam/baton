// The premise check of an open action, shared by `baton next` and `baton tick` so that both
// decide the same thing about the same open action.

import type { Action } from "../core/actions.ts";
import type { ActionRecord } from "../log/actions.ts";
import type { TaskStore } from "../store/port.ts";

/**
 * An open WORK is re-printed (by `next`) or counted as the pending decision (by `tick`) only
 * while its premise holds: the task is still this session's and in progress. Otherwise the action
 * is stale: `next` closes it as `superseded` and decides anew; `tick` ignores it, so a stale WORK
 * produces no notify and no stall. Other kinds hold. `store` is only asked for a WORK. A WORK on an
 * EPIC never holds: an EPIC is not WORK (its action is PLAN or CLOSE_EPIC, computed).
 */
export async function openActionHolds(
  open: Pick<ActionRecord, "kind" | "task">,
  store: () => TaskStore,
): Promise<boolean> {
  if (open.kind !== "WORK") return true;
  if (!open.task) return false;
  const t = await store().getTask(open.task);
  return !!t && t.type !== "epic" && t.state.status === "InProgress" &&
    t.state.assignee === "AgentA";
}

/** A worker action kind that is decided afresh before it is re-printed (its premise is computed). */
export const isRedecidedKind = (k: string): boolean =>
  k === "ROLLOVER" || k === "PLAN" || k === "CLOSE_EPIC";

/** The task an action is about, when the decision names one (WORK's task, PLAN's / CLOSE_EPIC's epic). */
export function actionTask(a: Action): string | undefined {
  if ("task" in a) return a.task;
  return a.kind === "PLAN" || a.kind === "CLOSE_EPIC" ? a.target : undefined;
}

/**
 * Is `now` (a fresh decision) still the open ROLLOVER / PLAN / CLOSE_EPIC `open`? The same kind and
 * the same line (ROLLOVER) or the same epic (PLAN, CLOSE_EPIC); else the open action is stale.
 */
export function stillDecided(
  open: Pick<ActionRecord, "kind" | "task" | "commands">,
  now: Action,
): boolean {
  if (open.kind === "ROLLOVER") {
    return now.kind === "ROLLOVER" && now.commands.join("\n") === open.commands.join("\n");
  }
  return now.kind === open.kind && actionTask(now) === open.task;
}
