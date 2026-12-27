// decideDispatch(): the pure, table-driven dispatch decision (spec §3.3 DISPATCH, §3.4: dispatch,
// slot and model choice, throttling belong to the script). No I/O and no clock. Context size is
// never an input (spec I).

import type { Action } from "../core/actions.ts";
import { countingEpic } from "./held.ts";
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

/** beads' default priority (P2), for a task whose priority could not be read. */
const DEFAULT_PRIORITY = 2;

/** Dispatch order: the higher priority (smaller number) first, then the id. */
const byPriorityThenId = (a: DispatchTask, b: DispatchTask) =>
  (a.priority ?? DEFAULT_PRIORITY) - (b.priority ?? DEFAULT_PRIORITY) || byId(a, b);

/** A session or task id that may appear on a printed command line: letters, digits, `.`, `_`, `-`. */
export const SAFE_ID = /^[A-Za-z0-9._][A-Za-z0-9._-]*$/;
export const validId = (s: string): boolean => SAFE_ID.test(s);

/** The EPIC a task belongs to: itself when it is an epic, else its nearest epic ancestor. */
export function epicOf(t: DispatchTask): string | undefined {
  if (t.type === "epic") return t.id;
  return t.chain.find((a) => a.type === "epic")?.id;
}

/** The epic ancestors-or-self of a task, nearest first (closed ones too). */
export const taskEpicChain = (t: Pick<DispatchTask, "id" | "type" | "chain">): string[] => [
  ...(t.type === "epic" ? [t.id] : []),
  ...t.chain.filter((a) => a.type === "epic").map((a) => a.id),
];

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
 * May the owner of an EPIC take one of its children? (bt-rcq.41, bt-rcq.42) Only a child its
 * owner's PLAN created (`planned`), and only while everything the worker holds is an open EPIC of
 * that child's chain: the EPIC itself is held, not worked, so it does not make the worker busy.
 * Used by `baton task take` and by `baton dispatch --to <owner>`.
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

/** An EPIC at its limit: why one eligible task is held back. */
export interface EpicHold {
  epic: string;
  count: number;
  /** True: counted over the whole life, so nothing on the clock will free it. */
  lifetime: boolean;
  /** A container EPIC only: when its count can drop. */
  resetAt?: string;
}

/** The EPIC limit's verdict on one task: the hold, or undefined when the limit allows it. */
function epicHold(view: DispatchView, t: DispatchTask): EpicHold | undefined {
  const given = view.epicIfDispatched?.[t.id];
  if (given && given.count >= view.policy.epicLimit) {
    return { epic: given.epic, count: given.count, lifetime: true };
  }
  const epic = countingEpic(taskEpicChain(t), new Set(view.heldEpics));
  if (epic === undefined) return undefined;
  const container = (view.containerEpics ?? []).includes(epic);
  const count = (container ? view.epicDispatches[epic] : view.epicLifetime?.[epic]) ??
    view.epicDispatches[epic] ?? 0;
  if (count < view.policy.epicLimit) return undefined;
  const resetAt = container ? view.epicResetAt?.[epic] : undefined;
  return { epic, count, lifetime: !container, ...(resetAt ? { resetAt } : {}) };
}

/** The EPICs at their limit that hold back an eligible task, one entry per EPIC, by id. */
export function epicHolds(view: DispatchView): EpicHold[] {
  const holds = new Map<string, EpicHold>();
  for (const t of view.queue) {
    if (ineligibleReason(t, view.policy.scopeLabel) !== undefined) continue;
    const h = epicHold(view, t);
    // one EPIC may hold under both rules (itself and a child): the lifetime one is reported
    if (h && !holds.get(h.epic)?.lifetime) holds.set(h.epic, h);
  }
  return [...holds.values()].sort((a, b) => (a.epic < b.epic ? -1 : a.epic > b.epic ? 1 : 0));
}

/**
 * At most ONE DISPATCH: the first eligible task (by priority, then id) that is neither held back
 * by the EPIC limit nor throttled, to an idle worker with no active task, else to a new `w-<n>`
 * session within the worker cap. Returns a WAIT with the reason when work exists but is held back (never a
 * silent drop), and null when the queue has nothing eligible.
 */
export function decideDispatch(view: DispatchView): Action | null {
  const eligible = view.queue
    .filter((t) => ineligibleReason(t, view.policy.scopeLabel) === undefined)
    .sort(byPriorityThenId);
  if (eligible.length === 0) return null;

  let held: string | undefined;
  let chosen: DispatchTask | undefined;
  for (const t of eligible) {
    if (epicHold(view, t)) {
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
  // A worker holding only Blocked work is waiting on a blocker that may need this very slot.
  const live = view.workers.filter((w) => LIVE.has(w.runtime) && !w.blockedOnly).length;
  // No slot for a new session. A planned child of an EPIC a worker holds waits here without a
  // dispatch: its owner takes it through its own `next` (`baton task take`, bt-rcq.42), so it is
  // not an orchestrator action counted against the EPIC (R11 (3)).
  if (live >= view.policy.maxWorkers) return wait(WAIT_NO_CAPACITY);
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
