// The premise check of an open action, shared by `baton next` and `baton tick` so that both
// decide the same thing about the same open action.

import type { ActionRecord } from "../log/actions.ts";
import type { TaskStore } from "../store/port.ts";

/**
 * An open WORK is re-printed (by `next`) or counted as the pending decision (by `tick`) only
 * while its premise holds: the task is still this session's and in progress. Otherwise the action
 * is stale: `next` closes it as `superseded` and decides anew; `tick` ignores it, so a stale WORK
 * produces no notify and no stall. Other kinds hold. `store` is only asked for a WORK.
 */
export async function openActionHolds(
  open: Pick<ActionRecord, "kind" | "task">,
  store: () => TaskStore,
): Promise<boolean> {
  if (open.kind !== "WORK") return true;
  if (!open.task) return false;
  const t = await store().getTask(open.task);
  return !!t && t.state.status === "InProgress" && t.state.assignee === "AgentA";
}
