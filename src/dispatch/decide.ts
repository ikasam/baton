// decideDispatch(): the pure, table-driven dispatch decision (spec §3.3 DISPATCH, §3.4: dispatch,
// slot and model choice, throttling belong to the script). No I/O and no clock. Context size is
// never an input (spec I).

import type { Action } from "../core/actions.ts";
import { throttle } from "./usage.ts";
import {
  type DispatchPolicy,
  type DispatchTask,
  type DispatchView,
  INVALID_SCOPE_LABEL,
  WAIT_EPIC_LIMIT,
  WAIT_NO_CAPACITY,
  WAIT_NO_CWD,
  WAIT_USAGE_THROTTLED,
  type WorkerSlot,
} from "./types.ts";

export const LABEL_NEEDS_REPLY = "needs-reply";

const byId = (a: { id: string }, b: { id: string }) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/** A session or task id that may appear on a printed command line: letters, digits, `.`, `_`, `-`. */
export const SAFE_ID = /^[A-Za-z0-9._][A-Za-z0-9._-]*$/;
export const validId = (s: string): boolean => SAFE_ID.test(s);

/** The EPIC a task belongs to: itself when it is an epic, else its nearest epic ancestor. */
export function epicOf(t: DispatchTask): string | undefined {
  if (t.type === "epic") return t.id;
  return t.chain.find((a) => a.type === "epic")?.id;
}

/**
 * Why a task is not in the dispatch queue, or undefined when it is. Gates, requests (the unit
 * itself), tasks waiting for a reply or held by anyone, tasks with an open blocker, and children
 * of an EPIC that a worker holds are all excluded.
 */
export function ineligibleReason(t: DispatchTask, scopeLabel?: string): string | undefined {
  if (!validId(t.id)) return "task id has characters that are not safe on a command line";
  // The pilot scope (policy `scopeLabel`): a task without the label is out of range, for dispatch,
  // tick and notify alike. Unset = every task is in range.
  if (scopeLabel !== undefined && !t.labels.includes(scopeLabel)) {
    return scopeLabel === INVALID_SCOPE_LABEL
      ? "out of scope (dispatch-policy.json is unreadable or its scopeLabel is not a plain label)"
      : `out of scope (no label ${scopeLabel})`;
  }
  // An unassigned Blocked task is what a reason-2 retire leaves (the release keeps the status):
  // once its blockers are closed the dispatch unblocks it before the handoff (src/dispatch/run.ts).
  // While one is open it is not eligible, and the reason says so.
  if (t.status === "Blocked" && t.holder === "none" && t.assignee === "") {
    if (t.openBlockers.length > 0) return "open blocker";
  } else if (t.status !== "Open") return `status ${t.status}`;
  if (t.holder !== "none" || t.assignee !== "") return `held by ${t.assignee || t.holder}`;
  if (t.type === "gate") return "gate";
  if (t.labels.includes("request")) return "request";
  if (t.labels.includes(LABEL_NEEDS_REPLY)) return "needs-reply";
  if (t.openBlockers.length > 0) return "open blocker";
  for (const a of t.chain) {
    if (a.type !== "epic" || a.status === "Closed") continue;
    // (a child its owner's PLAN created is the exception: the owner made it for others to do)
    if (a.holder === "worker" && !t.planned) return "child of an epic held by a worker";
    // An EPIC its owner parked has its assignee cleared and `wake_to` set: it still belongs to
    // that holder, so its children are not handed out around it.
    const parked = a.wakeHolder ?? "none";
    if (parked === "user" || (parked === "worker" && !t.planned)) {
      return `child of an epic parked for ${parked === "user" ? "the user" : "a worker"}`;
    }
  }
  return undefined;
}

/** The model for a new worker: the first label of the task found in the table. */
export function modelFor(t: DispatchTask, p: DispatchPolicy): string {
  for (const l of [...t.labels].sort()) {
    if (Object.hasOwn(p.modelByLabel, l)) return p.modelByLabel[l];
  }
  return p.defaultModel;
}

const LIVE: ReadonlySet<WorkerSlot["runtime"]> = new Set([
  "starting",
  "idle",
  "working",
  "dialog",
  "unknown",
]);

/** Does this runtime state occupy a worker slot? (`unknown` counts: never assume it is free.) */
export const isLiveRuntime = (r: WorkerSlot["runtime"]): boolean => LIVE.has(r);

/** The next `w-<n>` session id: one past the highest in L6, any state. */
export function nextWorkerId(workers: { id: string }[]): string {
  let max = 0;
  for (const w of workers) {
    const m = /^w-(\d+)$/.exec(w.id);
    if (m) max = Math.max(max, Number(m[1]));
  }
  return `w-${max + 1}`;
}

/**
 * May the owner of an EPIC take one of its children? (bt-rcq.41) Only a child its owner's PLAN
 * created (`planned`), and only while everything the worker holds is an open EPIC of that child's
 * chain: the EPIC itself is held, not worked, so it does not make the worker busy. Without this a
 * one-worker pilot deadlocks: the owner holds the only slot and waits for the child, and the child
 * waits for a slot.
 */
export function ownerMayTake(
  task: Pick<DispatchTask, "planned" | "chain">,
  held: readonly { id: string; type?: string }[],
): boolean {
  if (!task.planned) return false;
  return held.every((h) => h.type === "epic" && task.chain.some((a) => a.id === h.id));
}

const SAFE = /^[A-Za-z0-9._:\/+][A-Za-z0-9._:\/+-]*$/;
const q = (s: string) => (SAFE.test(s) ? s : `'${s.replaceAll("'", `'\\''`)}'`);

const wait = (source: string): Action => ({
  kind: "WAIT",
  source,
  commands: [],
  accepts: ["none"],
});

/**
 * At most ONE DISPATCH: the oldest eligible task (id order) that is neither held back by the EPIC
 * limit nor throttled, to an idle worker with no active task, else to a new `w-<n>` session
 * within the worker cap. Returns a WAIT with the reason when work exists but is held back (never a
 * silent drop), and null when the queue has nothing eligible.
 */
export function decideDispatch(view: DispatchView): Action | null {
  const eligible = view.queue
    .filter((t) => ineligibleReason(t, view.policy.scopeLabel) === undefined)
    .sort(byId);
  if (eligible.length === 0) return null;

  let held: string | undefined;
  let chosen: DispatchTask | undefined;
  for (const t of eligible) {
    const epic = epicOf(t);
    if (epic !== undefined && (view.epicDispatches[epic] ?? 0) >= view.policy.epicLimit) {
      held ??= WAIT_EPIC_LIMIT;
      continue;
    }
    if (throttle(view.usage, t, view.policy.fiveHourLimit).throttled) {
      held ??= WAIT_USAGE_THROTTLED;
      continue;
    }
    chosen = t;
    break;
  }
  if (!chosen) return wait(held!);

  const free = view.workers
    .filter((w) => w.runtime === "idle" && w.activeTasks === 0 && validId(w.id))
    .sort(byId)[0];
  if (free) {
    if (free.promptPending) {
      // Its bootstrap prompt was never delivered: only the --create line re-delivers it.
      if (!view.policy.cwd) return wait(WAIT_NO_CWD);
      return {
        kind: "DISPATCH",
        target: chosen.id,
        to: free.id,
        commands: [
          `baton dispatch ${q(chosen.id)} --to ${q(free.id)} --create --model ${
            q(modelFor(chosen, view.policy))
          } --cwd ${q(view.policy.cwd)}`,
        ],
        accepts: ["ok", "failed"],
      };
    }
    return {
      kind: "DISPATCH",
      target: chosen.id,
      to: free.id,
      commands: [`baton dispatch ${q(chosen.id)} --to ${q(free.id)}`],
      accepts: ["ok", "failed"],
    };
  }
  const live = view.workers.filter((w) => LIVE.has(w.runtime)).length;
  if (live >= view.policy.maxWorkers) {
    // No slot for a new session: a planned child goes to the idle owner of its EPIC, which holds
    // only EPICs (bt-rcq.41); else the wait is no_capacity.
    const owner = chosen.planned
      ? view.workers.find((w) =>
        w.runtime === "idle" && !w.promptPending && validId(w.id) &&
        w.activeTasks > 0 && w.activeTasks === (w.ownedEpics?.length ?? 0) &&
        ownerMayTake(chosen!, (w.ownedEpics ?? []).map((id) => ({ id, type: "epic" })))
      )
      : undefined;
    if (!owner) return wait(WAIT_NO_CAPACITY);
    return {
      kind: "DISPATCH",
      target: chosen.id,
      to: owner.id,
      commands: [`baton dispatch ${q(chosen.id)} --to ${q(owner.id)}`],
      accepts: ["ok", "failed"],
    };
  }
  if (!view.policy.cwd) return wait(WAIT_NO_CWD);
  const to = nextWorkerId(view.workers);
  return {
    kind: "DISPATCH",
    target: chosen.id,
    to,
    commands: [
      `baton dispatch ${q(chosen.id)} --to ${q(to)} --create --model ${
        q(modelFor(chosen, view.policy))
      } --cwd ${q(view.policy.cwd)}`,
    ],
    accepts: ["ok", "failed"],
  };
}
