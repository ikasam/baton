// Builds the pure `DispatchView` from the store, L6, the runtime, L1 and `usage.json`. All I/O of
// the dispatch decision is here; decide.ts stays pure.

import type { ActionLog, Clock, LogEvent } from "../log/actions.ts";
import { isGoneState, isLeavingState, type SessionRecord } from "../log/sessions.ts";
import type { RuntimeAdapter } from "../runtime/port.ts";
import type { TaskStore } from "../store/port.ts";
import { ineligibleReason, isLiveRuntime, taskEpicChain, validId } from "./decide.ts";
import { countingEpic, workerHeldEpics } from "./held.ts";
import { readUsage, throttle } from "./usage.ts";
import {
  DEFAULT_DISPATCH_POLICY,
  type DispatchPolicy,
  type DispatchTask,
  type DispatchView,
  type Holder,
  INVALID_SCOPE_LABEL,
  SCOPE_LABEL,
  type WorkerSlot,
} from "./types.ts";

export interface ViewDeps {
  /** The orchestrator session reading the queue. */
  session: string;
  stateDir: string;
  clock: Clock;
  log: ActionLog;
  sessions: { list(): Promise<SessionRecord[]> };
  /** A store for any session (reads are session-independent). */
  makeStore(session: string): TaskStore;
  runtime?: Pick<RuntimeAdapter, "state">;
  /** Default working directory of a new worker. */
  cwd?: string;
  read?: (path: string) => Promise<string>;
}

/** The exec command and detail that make a dispatch count against its EPIC (R11(3)). */
export const dispatchCommand = (task: string, to: string) => `dispatch ${task} --to ${to}`;
export const epicDetail = (epic: string) => `epic=${epic}`;

const EPIC_DETAIL = /^epic=(\S+)$/;

/**
 * The epic chain (itself first) of every EPIC that a recorded dispatch names, read from the store so
 * that the dispatch is counted against the topmost held one. A store failure propagates (no count,
 * no dispatch). An EPIC the store does not have stays its own chain.
 */
export async function recordedEpicChains(
  store: TaskStore,
  events: LogEvent[],
): Promise<Map<string, string[]>> {
  const chains = new Map<string, string[]>();
  for (const e of events) {
    if (e.type !== "exec" || !e.ok || !e.command.startsWith("dispatch ")) continue;
    const epic = EPIC_DETAIL.exec(e.detail ?? "")?.[1];
    if (!epic || chains.has(epic)) continue;
    const t = await store.getDispatchTask?.(epic);
    chains.set(epic, [epic, ...(t ? taskEpicChain(t).filter((a) => a !== epic) : [])]);
  }
  return chains;
}

/**
 * Dispatches recorded in L1 per counting EPIC (countingEpic) within the sliding window ending at
 * `now`: successful `dispatch` execs whose detail names an EPIC. A PLAN is the worker creating its
 * own subtasks, so it is not counted. `resetAt` is when the oldest counted dispatch of each EPIC
 * leaves the window (the earliest moment its count can drop).
 */
export function epicDispatchWindow(
  events: LogEvent[],
  now: Date,
  windowMs: number,
  keyOf: (epic: string) => string = (e) => e,
): { counts: Record<string, number>; resetAt: Record<string, string> } {
  const counts: Record<string, number> = {};
  const oldest: Record<string, number> = {};
  for (const e of events) {
    if (e.type !== "exec" || !e.ok || !e.command.startsWith("dispatch ")) continue;
    const m = EPIC_DETAIL.exec(e.detail ?? "");
    if (!m) continue;
    const at = Date.parse(e.at);
    if (Number.isNaN(at) || now.getTime() - at >= windowMs) continue;
    const key = keyOf(m[1]);
    counts[key] = (counts[key] ?? 0) + 1;
    oldest[key] = Math.min(oldest[key] ?? at, at);
  }
  const resetAt: Record<string, string> = {};
  if (Number.isFinite(windowMs)) {
    for (const [k, v] of Object.entries(oldest)) resetAt[k] = new Date(v + windowMs).toISOString();
  }
  return { counts, resetAt };
}

/**
 * The counts the EPIC limit applies to (R11(3)). An EPIC is limited over its whole life, except a
 * container EPIC (policy `containerEpics`, a bin for tasks that no worker ever held), which is
 * limited within the sliding window. `resetAt` has container EPICs only. `chains` comes from
 * recordedEpicChains; `aboutToBeHeld` names an EPIC the dispatch being judged gives to a worker.
 */
export function epicBudget(
  events: LogEvent[],
  now: Date,
  policy: DispatchPolicy,
  chains: ReadonlyMap<string, string[]> = new Map(),
  aboutToBeHeld?: string,
) {
  const held = workerHeldEpics(events);
  if (aboutToBeHeld !== undefined) held.add(aboutToBeHeld);
  const keyOf = (e: string) => countingEpic(chains.get(e) ?? [e], held)!;
  const lifetime = epicDispatchWindow(events, now, Infinity, keyOf).counts;
  const containers = (policy.containerEpics ?? []).filter((e) => !held.has(e));
  const win = epicDispatchWindow(events, now, policy.epicWindowMs, keyOf);
  const counts = { ...lifetime };
  const resetAt: Record<string, string> = {};
  for (const e of containers) {
    if (win.counts[e] === undefined) delete counts[e];
    else {
      counts[e] = win.counts[e];
      resetAt[e] = win.resetAt[e];
    }
  }
  return { counts, resetAt, lifetime, containers, held };
}

/**
 * Fill `wakeHolder` of the open EPIC ancestors that nobody holds: a parked EPIC (assignee
 * cleared, `wake_to` set by its owner) is read through the store's `wake_to`. `cache` is shared
 * across tasks of one pass so each EPIC is read once. A read failure leaves the EPIC unmarked
 * (never blocks the queue; the handoff itself is still guarded).
 */
export async function markParkedEpics<T extends DispatchTask>(
  store: TaskStore,
  tasks: T[],
  cache: Map<string, Holder> = new Map(),
): Promise<T[]> {
  for (const t of tasks) {
    for (const a of t.chain) {
      if (a.type !== "epic" || a.status === "Closed" || a.holder !== "none") continue;
      let h = cache.get(a.id);
      if (h === undefined) {
        h = "none";
        try {
          const w = (await store.getTask(a.id))?.state.wake_to;
          h = w === "AgentA" || w === "AgentB" ? "worker" : w === "User" ? "user" : "none";
        } catch { /* unreadable: leave unmarked */ }
        cache.set(a.id, h);
      }
      a.wakeHolder = h;
    }
  }
  return tasks;
}

/** One dispatch task with its parked EPIC ancestors marked. */
export async function readDispatchTask(store: TaskStore, id: string): Promise<DispatchTask | null> {
  const t = await store.getDispatchTask?.(id);
  if (!t) return null;
  await markParkedEpics(store, [t]);
  return t;
}

/** `dispatch-policy.json` in the state dir may override fields of the default policy. */
export async function readPolicy(
  stateDir: string,
  read: (path: string) => Promise<string> = (p) => Deno.readTextFile(p),
): Promise<DispatchPolicy> {
  const p: DispatchPolicy = {
    ...DEFAULT_DISPATCH_POLICY,
    modelByLabel: { ...DEFAULT_DISPATCH_POLICY.modelByLabel },
  };
  let o: Record<string, unknown>;
  let text: string;
  try {
    text = await read(`${stateDir}/dispatch-policy.json`);
  } catch (e) {
    // no file = no policy (the defaults); a file that is there but cannot be read may hold a scope
    if (e instanceof Deno.errors.NotFound) return p;
    return { ...p, scopeLabel: INVALID_SCOPE_LABEL };
  }
  try {
    const j = JSON.parse(text);
    if (typeof j !== "object" || j === null || Array.isArray(j)) {
      return { ...p, scopeLabel: INVALID_SCOPE_LABEL };
    }
    o = j as Record<string, unknown>;
  } catch {
    // a truncated or corrupt file must not silently drop a scope it may have held: fail closed
    return { ...p, scopeLabel: INVALID_SCOPE_LABEL };
  }
  const posInt = (v: unknown) => typeof v === "number" && Number.isInteger(v) && v >= 1;
  if (posInt(o.maxWorkers)) p.maxWorkers = o.maxWorkers as number;
  if (posInt(o.epicLimit)) p.epicLimit = o.epicLimit as number;
  if (typeof o.epicWindowHours === "number" && o.epicWindowHours > 0) {
    p.epicWindowMs = o.epicWindowHours * 3_600_000;
  }
  // any other shape lists nothing: every EPIC then has the lifetime limit (the strict side)
  if (
    Array.isArray(o.containerEpics) &&
    o.containerEpics.every((e) => typeof e === "string" && validId(e))
  ) p.containerEpics = o.containerEpics as string[];
  if (typeof o.fiveHourLimit === "number" && o.fiveHourLimit > 0 && o.fiveHourLimit <= 1) {
    p.fiveHourLimit = o.fiveHourLimit;
  }
  if (typeof o.defaultModel === "string" && o.defaultModel) p.defaultModel = o.defaultModel;
  if (typeof o.cwd === "string" && o.cwd) p.cwd = o.cwd;
  if (typeof o.workspace === "string" && o.workspace) p.workspace = o.workspace;
  if (o.scopeLabel !== undefined) {
    // fail closed: a scope that is set but not a plain label keeps every task out of range
    p.scopeLabel = typeof o.scopeLabel === "string" && SCOPE_LABEL.test(o.scopeLabel)
      ? o.scopeLabel
      : INVALID_SCOPE_LABEL;
  }
  if (typeof o.modelByLabel === "object" && o.modelByLabel !== null) {
    for (const [k, v] of Object.entries(o.modelByLabel)) {
      if (typeof v === "string" && v) p.modelByLabel[k] = v;
    }
  }
  return p;
}

/** True when the session holds work and every task it holds is Blocked (bt-0nv). */
export function holdsOnlyBlocked(held: readonly { state: { status: string } }[]): boolean {
  return held.length > 0 && held.every((t) => t.state.status === "Blocked");
}

/**
 * The dispatch view, or undefined when the store cannot list the queue (a store that only serves
 * the worker flow): the orchestrator then has nothing to dispatch.
 */
export async function loadDispatchView(deps: ViewDeps): Promise<DispatchView | undefined> {
  const store = deps.makeStore(deps.session);
  if (!store.listUnassignedOpen) return undefined;
  const queue = await markParkedEpics(store, await store.listUnassignedOpen());
  const workers: WorkerSlot[] = [];
  for (const r of await deps.sessions.list()) {
    if (r.role !== "worker") continue;
    if (isGoneState(r.state)) {
      if (isLeavingState(r.state) && deps.runtime) {
        // still counted against the live-worker cap while its runtime is there, never chosen as
        // free (`activeTasks: 1`)
        let runtime: WorkerSlot["runtime"] = "unknown";
        try {
          runtime = await deps.runtime.state(r.handle);
        } catch { /* unknown counts as live */ }
        workers.push({ id: r.id, runtime, activeTasks: 1 });
      } else {
        workers.push({ id: r.id, runtime: "stopped", activeTasks: 0 });
      }
      continue;
    }
    let runtime: WorkerSlot["runtime"] = "unknown";
    if (deps.runtime) {
      try {
        runtime = await deps.runtime.state(r.handle);
      } catch {
        runtime = "unknown";
      }
    }
    let activeTasks: number;
    let blockedOnly = false;
    try {
      const held = await deps.makeStore(r.id).listSessionTasks();
      activeTasks = held.length;
      blockedOnly = holdsOnlyBlocked(held);
    } catch {
      activeTasks = 1; // unreadable: treat the session as busy, never as free
    }
    workers.push({
      id: r.id,
      runtime,
      activeTasks,
      blockedOnly,
      promptPending: r.state === "planned",
    });
  }
  const policy = await readPolicy(deps.stateDir, deps.read);
  if (policy.cwd === undefined && deps.cwd) policy.cwd = deps.cwd;
  const events = await deps.log.events();
  const chains = await recordedEpicChains(store, events);
  const budget = epicBudget(events, deps.clock(), policy, chains);
  // dispatching an EPIC gives it to a worker, so what its child EPICs used then counts against it
  const epicIfDispatched: Record<string, { epic: string; count: number }> = {};
  for (const t of queue) {
    if (t.type !== "epic" || budget.held.has(t.id)) continue;
    const b = epicBudget(events, deps.clock(), policy, chains, t.id);
    const epic = countingEpic(taskEpicChain(t), b.held)!;
    epicIfDispatched[t.id] = { epic, count: b.lifetime[epic] ?? 0 };
  }
  return {
    // a container EPIC is a bin that nobody holds: it is never dispatched by `next` itself
    queue: queue.filter((t) => !budget.containers.includes(t.id)),
    workers,
    usage: await readUsage(deps.stateDir, deps.clock(), deps.read),
    policy,
    epicDispatches: budget.counts,
    epicResetAt: budget.resetAt,
    epicLifetime: budget.lifetime,
    containerEpics: budget.containers,
    heldEpics: [...budget.held],
    epicIfDispatched,
  };
}

/**
 * The part of the orchestrator's L1 input snapshot that comes from gate state (R14 compares it):
 * the open gates, the reviews pending and the `other` turn awaiting an ASK. Changes when a gate
 * opens or closes or a review becomes due, so such a wake is not an empty one. `open`: undefined
 * = never read (no gate was ever opened), null = the task store could not be read. Undefined when
 * there is nothing gate-related (the snapshot of a session without gates is unchanged).
 */
export function gateInput(g: {
  open?: string[] | null;
  review: string[];
  ask: string | null;
}): unknown {
  const open = g.open === null ? null : [...(g.open ?? [])].sort();
  if (open !== null && open.length === 0 && g.review.length === 0 && g.ask === null) {
    return undefined;
  }
  return { open, review: [...g.review].sort(), ask: g.ask };
}

/**
 * The part of the orchestrator's L1 input snapshot that comes from scenes (R14 compares it): the
 * scenes not routed yet and the scene whose LLM judgment is due. Changes when a scene appears, is
 * routed (by a rule, Jev, the judgment or the gate) or a judge becomes due, so a wake that follows
 * such a change is not empty. Undefined when there are none (the snapshot of a session without
 * scenes is unchanged).
 */
export function sceneInput(s: { pending: string[]; judge: string | null }): unknown {
  if (s.pending.length === 0 && s.judge === null) return undefined;
  return { pending: [...s.pending].sort(), judge: s.judge };
}

/** The part of the orchestrator's L1 input snapshot that comes from dispatch (R14 compares it). */
export function dispatchInput(view: DispatchView | undefined): unknown {
  if (!view) return null;
  return {
    eligible: view.queue
      .filter((t) => ineligibleReason(t, view.policy.scopeLabel) === undefined)
      .map((t) => t.id)
      .sort(),
    workers: view.workers.map((w) => [w.id, w.runtime, w.activeTasks, w.blockedOnly === true])
      .sort(),
    usage: view.usage.known ? "known" : "unknown",
    // The throttle verdict per eligible task, not the raw shares: a reading that crosses a
    // threshold changes the decision (so a wake is not empty), while a drift inside the same
    // verdict does not make every wake look like a change.
    throttled: view.queue
      .filter((t) =>
        ineligibleReason(t, view.policy.scopeLabel) === undefined &&
        throttle(view.usage, t, view.policy.fiveHourLimit).throttled
      )
      .map((t) => t.id)
      .sort(),
    epics: view.epicDispatches,
    // The policy verdicts (not the raw limits): a lowered cap or EPIC limit changes the decision,
    // so a wake that follows it is not empty; an unchanged verdict leaves the snapshot alone.
    noCapacity: view.workers.filter((w) => isLiveRuntime(w.runtime) && !w.blockedOnly).length >=
      view.policy.maxWorkers,
    epicHeld: Object.entries(view.epicDispatches)
      .filter(([, n]) => n >= view.policy.epicLimit)
      .map(([e]) => e)
      .sort(),
  };
}
