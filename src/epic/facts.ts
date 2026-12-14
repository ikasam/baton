// The I/O of EPIC ownership: read the children of an owned EPIC (task store), the state of their
// PRs (the injected PrPort), and the L1 record of a PLAN that was begun. The pure verdict is
// src/epic/model.ts. A read that fails is `unknown` and never fails the caller.

import type { LogEvent } from "../log/actions.ts";
import type { ChildInfo, TaskStore, TaskView } from "../store/port.ts";
import { isParked } from "../core/decide.ts";
import { type EpicFacts, prOfRef, type PrState } from "./model.ts";

/** The state of a GitHub PR by URL. Never throws: any failure is `unknown`. */
export interface PrPort {
  state(url: string): Promise<PrState>;
}

/** The exec command of the intent of a PLAN (detail = the plan hash) and of its completion. */
export const planIntentCommand = (epic: string) => `plan ${epic} intent`;
export const planChildCommand = (epic: string, i: number, id: string) =>
  `plan ${epic} child ${i} ${id}`;
export const planDoneCommand = (epic: string) => `plan ${epic} done`;
/** The exec commands of `epic close`: the intent first, then the close itself. */
export const closeIntentCommand = (epic: string) => `epic close ${epic} intent`;
export const closeDoneCommand = (epic: string) => `epic close ${epic}`;

/**
 * The recorded PLAN of an EPIC: the hash of the plan whose intent was written last, and whether it
 * finished (a `plan <epic> done` after it). `undefined` = no PLAN was begun.
 */
export function recordedPlan(
  events: LogEvent[],
  epic: string,
): { hash: string; done: boolean } | undefined {
  let found: { hash: string; done: boolean } | undefined;
  for (const e of events) {
    if (e.type !== "exec" || !e.ok) continue;
    if (e.command === planIntentCommand(epic)) found = { hash: e.detail ?? "", done: false };
    else if (e.command === planDoneCommand(epic) && found) found = { ...found, done: true };
  }
  return found;
}

/** The overall deadline of the PR reads of one epic (each `gh` call has its own, shorter, timeout). */
export const PR_READ_DEADLINE_MS = 20_000;

/**
 * Read the state of every PR URL in parallel; a read that fails, or is not back by the deadline, is
 * `unknown` (it never closes anything). No port = every state is unknown.
 */
export async function readPrStates(
  port: PrPort | undefined,
  urls: string[],
  deadlineMs = PR_READ_DEADLINE_MS,
): Promise<Map<string, PrState>> {
  const out = new Map<string, PrState>();
  for (const u of urls) out.set(u, "unknown");
  if (!port) return out;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, deadlineMs);
  });
  try {
    const reads = [...new Set(urls)].map(async (u) => {
      try {
        const s = await port.state(u);
        out.set(u, s); // a read that lands after the deadline is not looked at again
      } catch {
        // stays unknown
      }
    });
    await Promise.race([Promise.all(reads), deadline]);
    // snapshot: the answers that arrived in time (later ones must not change a decided verdict)
    return new Map(out);
  } finally {
    clearTimeout(timer);
  }
}

export interface FactsDeps {
  store: TaskStore;
  /** Overall deadline of the PR reads, ms (default PR_READ_DEADLINE_MS; tests shorten it). */
  prDeadlineMs?: number;
  /** Absent = every PR state is unknown (a close is then never allowed). */
  pr?: PrPort;
  /**
   * The pilot scope (`dispatch-policy.json` `scopeLabel`): only a child carrying it is takeable by
   * its owner, as for dispatch. Unset = no scope.
   */
  scopeLabel?: string;
  /** L1 events (or a reader of them), for a PLAN that was begun and not finished. */
  events: LogEvent[] | (() => Promise<LogEvent[]>);
}

/** The children (and, once all are closed, the PR states) of `epic`; null when unreadable. */
export async function readEpicFacts(deps: FactsDeps, epic: string): Promise<EpicFacts | null> {
  let kids: ChildInfo[] | null;
  try {
    if (!deps.store.listChildren) return null;
    kids = await deps.store.listChildren(epic);
  } catch {
    return null;
  }
  if (!kids) return null;
  const allClosed = kids.length > 0 && kids.every((k) => k.closed);
  const children = [];
  const exact: { url: string; n: number; state?: PrState }[] = [];
  const closedIds = new Set(kids.filter((k) => k.closed).map((k) => k.id));
  for (const k of kids) {
    const pr = prOfRef(k.externalRef);
    if (pr && pr.state === undefined) exact.push(pr);
    // takeable by the owner: plan committed, open, unassigned, every blocker a closed child here
    // and in range for dispatch (the pilot scope, `needs-reply`): what `baton task take` checks,
    // so a RUN that would be refused is never printed (a refusal changes nothing and would repeat)
    const labels = k.labels ?? [];
    const inRange = (deps.scopeLabel === undefined || labels.includes(deps.scopeLabel)) &&
      !labels.includes("needs-reply");
    // (a `blocked` one is what a reason-2 retire leaves; its blockers are closed here, and the
    // take unblocks it first, like a dispatch)
    const claimable = k.planned === true && (k.status === "open" || k.status === "blocked") &&
      !k.assignee && inRange &&
      k.blockers.every((b) => closedIds.has(b));
    // closed with nothing recorded to check: no ref at all and not marked `no-pr` (bt-rcq.43)
    const unrecorded = k.closed && !(k.externalRef ?? "").trim() && !labels.includes("no-pr");
    children.push({
      id: k.id,
      closed: k.closed,
      ...(pr ? { pr } : {}),
      ...(unrecorded ? { unrecorded } : {}),
      ...(claimable ? { claimable } : {}),
    });
  }
  // only when every child is closed: no `gh` call needlessly, and none that could fail `next`.
  // All states are read in parallel under one deadline; what is not back by then is unknown.
  if (allClosed && exact.length > 0) {
    const states = await readPrStates(deps.pr, exact.map((p) => p.url), deps.prDeadlineMs);
    for (const p of exact) p.state = states.get(p.url) ?? "unknown";
  }
  let events: LogEvent[];
  try {
    events = typeof deps.events === "function" ? await deps.events() : deps.events;
  } catch {
    return null; // a PLAN's record cannot be read: unknown, never planned or closed
  }
  const plan = recordedPlan(events, epic);
  return { children, ...(plan && !plan.done ? { planIncomplete: true } : {}) };
}

/**
 * The worker's own tasks with the facts of each started, held EPIC attached (`epic`; null when
 * unreadable). Every path that decides for a worker (`next`, tick, notify, the rollover re-checks)
 * reads its tasks through this, so they all see the same EPIC state.
 */
export async function attachEpicFacts(
  deps: FactsDeps,
  tasks: TaskView[],
): Promise<TaskView[]> {
  const out: TaskView[] = [];
  for (const t of tasks) {
    if (
      t.type === "epic" && t.state.status === "InProgress" && !isParked(t) &&
      t.openBlockers.length === 0
    ) {
      out.push({ ...t, epic: await readEpicFacts(deps, t.id) });
    } else out.push(t);
  }
  return out;
}
