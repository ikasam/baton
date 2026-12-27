// R11 (3): the orchestrator's support actions per EPIC given to a worker (goal sk-w6pc (3)).
// Counted as support actions, not writes; what cannot be counted is unknown, never 0. Pure: the CLI
// reads the files and passes their content in.

import { countingEpic, supersededWithoutRun, workerHeldSince } from "../dispatch/held.ts";
import type { LogEvent } from "../log/actions.ts";

export const SUPPORT_LIMIT = 3;

/** Actors that are the orchestrator, besides every session L1 shows with role orchestrator. */
const ORCHESTRATOR_ACTORS = ["orchestrator", "baton-rebuild"];

/** A comment a wrapper wrote for a state change or a merge: a record, not words to the holder. */
const AUTOMATIC =
  /^(Row disposition:|merge_deploy:|(block|unblock|handoff|takeback|release|close|defer|undefer|start) by orchestrator(:|\n|$))/;

/** One row of the beads events export (`bd events export`). */
export interface BeadsEvent {
  seq: number;
  at: number;
  op: string;
  task: string;
  /** null = the row names no actor. */
  actor: string | null;
  /** "" = nobody. The state after the write, as are `status` and `type`. */
  assignee: string;
  status: string;
  type: string;
  comment?: string;
  dep?: { kind: string; target: string };
}

/**
 * Parses the NDJSON export. Every readable row is returned (so a failure seen in part of the file
 * still fails); any problem means the set is not complete. The sequence must run from 1 without a
 * gap: a trimmed journal is a partial one.
 */
export function parseBeadsEvents(
  text: string | null | undefined,
): { events: BeadsEvent[]; problems: string[] } {
  if (text === undefined) return { events: [], problems: ["not supplied (--beads-events)"] };
  if (text === null) return { events: [], problems: ["the file could not be read"] };
  const events: BeadsEvent[] = [];
  const problems: string[] = [];
  const str = (v: unknown): v is string => typeof v === "string" && v.length > 0;
  const obj = (v: unknown): v is Record<string, unknown> =>
    typeof v === "object" && v !== null && !Array.isArray(v);
  text.split("\n").forEach((line, i) => {
    if (line.trim() === "") return;
    let r: unknown;
    try {
      r = JSON.parse(line);
    } catch {
      r = undefined;
    }
    const at = obj(r) && str(r.ts) ? Date.parse(r.ts) : NaN;
    // a delete leaves no state: its issue is null, and it is filled in below
    const gone = obj(r) && r.op === "delete" && r.issue === null;
    if (
      !obj(r) || !Number.isInteger(r.seq) || Number.isNaN(at) || !str(r.op) || !str(r.issue_id) ||
      (!gone && (!obj(r.issue) || !str(r.issue.status) || !str(r.issue.issue_type))) ||
      (r.op === "comment" && !(obj(r.comment) && typeof r.comment.text === "string")) ||
      (r.op.startsWith("dep_") && !(obj(r.dep) && str(r.dep.kind) && str(r.dep.target)))
    ) {
      problems.push(`line ${i + 1}: malformed or a required field is missing`);
      return;
    }
    const issue = (gone ? { status: "", issue_type: "" } : r.issue) as Record<string, unknown>;
    events.push({
      seq: r.seq as number,
      at,
      op: r.op,
      task: r.issue_id,
      actor: str(r.actor) ? r.actor : null,
      assignee: str(issue.assignee) ? issue.assignee : "",
      status: issue.status as string,
      type: issue.issue_type as string,
      ...(r.op === "comment" ? { comment: (r.comment as { text: string }).text } : {}),
      ...(r.op.startsWith("dep_") ? { dep: r.dep as { kind: string; target: string } } : {}),
    });
  });
  events.sort((a, b) => a.seq - b.seq);
  // a deleted task keeps the last state it had, so the delete takes nothing from earlier records
  const last = new Map<string, BeadsEvent>();
  for (const e of events) {
    const before = last.get(e.task);
    if (e.op === "delete" && e.type === "" && before) {
      const { assignee, status, type } = before;
      Object.assign(e, { assignee, status, type });
    }
    last.set(e.task, e);
  }
  const gap = events.findIndex((e, i) => e.seq !== i + 1);
  if (events.length === 0) problems.push("the file has no events");
  else if (gap >= 0) problems.push(`the sequence is not complete at seq ${events[gap].seq}`);
  return { events, problems };
}

/** The L1 exec commands that are recorded after a write to the store (an intent is before it). */
const STORE_WRITE =
  /^(dispatch \S+ --to |close |block |baton task |epic close \S+$|plan \S+ (child |done$))/;
/** How much older than the latest such exec the latest beads event may be. */
const EXPORT_TOLERANCE_MS = 60_000;

export interface SupportUnit {
  kind: "dispatch" | "worker_change" | "creation" | "words";
  task: string;
  /** The records behind the unit, the folded ones too: `L1:<id>` and `beads:<seq>`. */
  sources: string[];
}

export interface EpicSupport {
  /** A worker held this EPIC: support other than dispatches counts, and a pass needs a declaration. */
  held: boolean;
  recorded: number;
  declared: number | "not declared";
  total: number;
  value: "pass" | "fail" | "unknown";
  units: SupportUnit[];
  plan: number;
  notify: number;
  /** How many items of the two lists are this EPIC's. */
  unattributed: number;
  excludedAutomatic: number;
  /** Why the value is unknown; only then. */
  unknownBecause?: string;
}

export interface SupportInput {
  events: LogEvent[];
  /** The content of `--beads-events`; undefined = not supplied, null = unreadable. */
  beadsEvents?: string | null;
  /** Names that are the user, so never a worker holder. */
  userActors?: readonly string[];
  /** The evaluator's `--unrecorded-support`. */
  declared?: ReadonlyMap<string, number>;
  containerEpics?: readonly string[];
}

interface Unit extends SupportUnit {
  epic: string;
  at: number;
  into?: Unit;
}

/** A dispatch of `task`: what a later write or comment may be folded into. */
interface Handover {
  task: string;
  to?: string;
  at: number;
  unit: Unit;
  changed?: boolean;
}

const find = (u: Unit): Unit => u.into ? find(u.into) : u;
const absorb = (into: Unit, u: Unit) => {
  const from = find(u);
  const to = find(into);
  if (from === to) return;
  to.sources.push(...from.sources);
  from.into = to;
};
const second = (ms: number) => Math.floor(ms / 1000) * 1000;
/** A handoff write may come this much before the exec that records a hand dispatch. */
const HANDOFF_MS = 10 * 60_000;

export function computeSupport(input: SupportInput) {
  const { events } = input;
  const { events: beads, problems } = parseBeadsEvents(input.beadsEvents);
  const since = workerHeldSince(events);
  const users = new Set(["user", ...(input.userActors ?? [])]);
  const orch = new Set(ORCHESTRATOR_ACTORS);
  const workers = new Set<string>();
  for (const e of events) {
    if (e.type === "issued") (e.role === "orchestrator" ? orch : workers).add(e.session);
  }
  const isWorker = (a: string) => a !== "" && !orch.has(a) && !users.has(a);
  /** A worker's write: an L1 worker session, or the assignee of that very task (its own write). */
  const workersOwn = (e: BeadsEvent) =>
    e.actor !== null && (workers.has(e.actor) || e.actor === e.assignee);

  // ---- the tree and the tasks, from the beads events --------------------------------------
  // once an EPIC, always one here: a later change of type must not drop the support it had
  const types = new Map(beads.map((e) => [e.task, e.type]));
  for (const e of beads) if (e.type === "epic") types.set(e.task, "epic");
  const byTask = new Map<string, BeadsEvent[]>();
  const parents = new Map<string, { seq: number; at: number; parent?: string }[]>();
  for (const e of beads) {
    byTask.set(e.task, [...(byTask.get(e.task) ?? []), e]);
    if (e.dep?.kind === "parent-child" && (e.op === "dep_add" || e.op === "dep_remove")) {
      const list = parents.get(e.task) ?? [];
      const current = list.at(-1)?.parent;
      const parent = e.op === "dep_add"
        ? e.dep.target
        : current === e.dep.target
        ? undefined
        : current;
      parents.set(e.task, [...list, { seq: e.seq, at: e.at, parent }]);
    }
  }
  /** The epic ancestors-or-self of `task`, nearest first, with the parent links `upTo` accepts. */
  const chain = (task: string, upTo: (c: { seq: number; at: number }) => boolean): string[] => {
    const out: string[] = [];
    const seen = new Set<string>();
    let id: string | undefined = task;
    while (id !== undefined && !seen.has(id)) {
      seen.add(id);
      if (types.get(id) === "epic") out.push(id);
      id = parents.get(id)?.findLast(upTo)?.parent;
    }
    return out;
  };
  const chainAtSeq = (task: string, seq: number) => chain(task, (c) => c.seq <= seq);
  const chainAtTime = (task: string, at: number) => chain(task, (c) => c.at <= at);
  /** The epic chain above a recorded EPIC id (itself first, also when the events do not know it). */
  const epicChain = (epic: string, at: number) => [
    epic,
    ...chainAtTime(epic, at).filter((e) => e !== epic),
  ];
  const statusAt = (task: string, seq: number) =>
    byTask.get(task)?.findLast((e) => e.seq <= seq)?.status;

  // ---- (a) dispatches, from L1 ------------------------------------------------------------
  const never = supersededWithoutRun(events);
  const execs = events.flatMap((e) => {
    const m = e.type === "exec" && e.ok ? /^dispatch (\S+) --to (\S+)$/.exec(e.command) : null;
    return m && e.type === "exec"
      ? [{ task: m[1], to: m[2], id: e.id, at: e.at, detail: e.detail, command: e.command }]
      : [];
  });
  const units: Unit[] = [];
  const handovers: Handover[] = [];
  const unrecorded: string[] = [];
  const dispatched = new Set<string>();
  let noEpic = 0;
  const dispatch = (
    task: string,
    epic: string | null | undefined,
    at: number,
    to: string | undefined,
    source: string,
  ) => {
    dispatched.add(task);
    const links = epic ? epicChain(epic, at) : chainAtTime(task, at);
    const key = countingEpic(links, since);
    // beads times are whole seconds: when a parent changed in the handoff's own second, which EPIC
    // it counts against cannot be told, so it is neither counted nor taken for a violation
    const root = epic || task;
    const before = second(at) - 1;
    const earlier = epic ? epicChain(epic, before) : chainAtTime(task, before);
    if (
      (byTask.get(root)?.[0].at ?? Infinity) < second(at) && countingEpic(earlier, since) !== key
    ) {
      problems.push(`the parent links of ${root} changed in the second of a dispatch`);
      return;
    }
    if (key === undefined) {
      noEpic++;
      return;
    }
    const unit: Unit = { kind: "dispatch", epic: key, task, at, sources: [source] };
    units.push(unit);
    handovers.push({ task, to, at, unit });
  };
  const tied = new Set<(typeof execs)[number]>();
  for (const e of events) {
    if (e.type !== "issued" || e.kind !== "DISPATCH" || never.has(e.id)) continue;
    const own = execs.filter((x) => x.id === e.id && x.task === e.task);
    const to = own[0]?.to ?? e.commands.join("\n").match(/ --to (\S+)/)?.[1];
    for (const x of own) if (x.to === own[0].to) tied.add(x);
    const epic = (e.input as { epic?: unknown } | null)?.epic;
    if (epic !== null && (typeof epic !== "string" || !epic)) {
      unrecorded.push(e.id);
      if (e.task) dispatched.add(e.task);
      continue;
    }
    dispatch(e.task ?? "", epic as string | null, Date.parse(e.issued_at), to, `L1:${e.id}`);
  }
  for (const x of execs) {
    if (tied.has(x)) continue;
    const epic = /^epic=(\S+)$/.exec(x.detail ?? "")?.[1];
    dispatch(x.task, epic, Date.parse(x.at), x.to, `L1:exec ${x.command} @${x.at}`);
  }
  handovers.sort((a, b) => a.at - b.at);

  // ---- (b) changes of worker --------------------------------------------------------------
  const unattributed: { ref: string; epic: string; task: string; actor: string | null }[] = [];
  const takebacks = new Map<number, Unit>();
  const holders = new Map<string, BeadsEvent>();
  for (const e of beads) {
    if (!isWorker(e.assignee)) continue;
    const last = holders.get(e.task);
    holders.set(e.task, e);
    if (!last || last.assignee === e.assignee || e.status === "closed") continue;
    const key = countingEpic(chainAtSeq(e.task, e.seq), since);
    if (key === undefined || !since.has(key)) continue;
    // a dispatch later than the change is its handoff only if nothing happened in between: once
    // the new worker started, or the holder changed again, that dispatch is a support of its own
    const movedOnBefore = (at: number) =>
      byTask.get(e.task)!.some((w) =>
        w.seq > e.seq && w.at < second(at) &&
        (w.status === "in_progress" || w.assignee !== e.assignee)
      );
    const next = handovers
      .filter((h) =>
        h.task === e.task && h.to === e.assignee && !h.changed && h.at >= second(last.at) &&
        h.at <= e.at + HANDOFF_MS && !movedOnBefore(h.at)
      )
      .sort((a, b) => Math.abs(a.at - e.at) - Math.abs(b.at - e.at))[0];
    let unit: Unit;
    if (next) {
      next.changed = true;
      unit = next.unit;
      unit.sources.push(`beads:${e.seq}`);
    } else {
      unit = {
        kind: "worker_change",
        epic: key,
        task: e.task,
        at: e.at,
        sources: [`beads:${e.seq}`],
      };
      units.push(unit);
    }
    // the write that shows the change is already a source of the unit, not an unattributed one
    if (e.op !== "comment") takebacks.set(e.seq, unit);
    // the takeback: the writes that took the task from the previous worker
    for (const w of byTask.get(e.task)!) {
      if (w.seq > last.seq && w.seq < e.seq && w.assignee !== last.assignee && w.op !== "comment") {
        takebacks.set(w.seq, unit);
      }
    }
  }

  /** The first event after `from` that shows the task started by `to` (by any worker if unknown). */
  const startOf = (task: string, from: number, to?: string) =>
    byTask.get(task)?.find((e) =>
      e.op !== "delete" && e.at >= second(from) && e.status === "in_progress" &&
      (to ? e.assignee === to : isWorker(e.assignee))
    );

  /**
   * How far after `from` a write can still belong to one handoff of `task`: up to the start by `to`
   * (by its first holder if unknown). Without a start in between, it ends where that holder loses
   * the task, or at the dispatch at `next`: a later start is that of another handoff.
   */
  const windowOf = (task: string, from: number, to?: string, next = Infinity) => {
    let holder: string | undefined;
    for (const e of byTask.get(task) ?? []) {
      if (e.op === "delete" || e.at < second(from)) continue;
      if (e.at >= second(next)) return { end: e.seq };
      if (to ? e.assignee === to : isWorker(e.assignee) && (holder ?? e.assignee) === e.assignee) {
        if (e.status === "in_progress") return { start: e };
        holder = e.assignee;
      } else if (holder !== undefined) return { end: e.seq };
    }
    return {};
  };
  const dispatchesOf = (task: string, from: number) =>
    handovers.filter((h) => h.task === task && h.at >= from);

  // ---- (c) tasks the orchestrator created ------------------------------------------------
  const creations = new Map<string, { seq: number; unit: Unit }>();
  for (const c of beads) {
    if (c.op !== "create") continue;
    const changes = parents.get(c.task) ?? [];
    // the create with the first parent written in its second, then every later parent change in
    // order (also within that second): the first one that puts it in a held subtree
    const first = changes.find((p) => p.at === c.at)?.seq ?? c.seq;
    const links = [first, ...changes.filter((p) => p.seq > first).map((p) => p.seq)];
    const link = links.find((seq) => chainAtSeq(c.task, seq).some((id) => since.has(id)));
    if (link === undefined) continue;
    const ids = chainAtSeq(c.task, link);
    const epic = countingEpic(ids, since)!;
    const at = Math.max(c.at, changes.find((p) => p.seq === link)?.at ?? c.at);
    if (c.actor === null || !orch.has(c.actor)) {
      if (!workersOwn(c)) {
        unattributed.push({ ref: `beads:${c.seq}`, epic, task: c.task, actor: c.actor });
      }
      continue;
    }
    const unit: Unit = { kind: "creation", epic, task: c.task, at, sources: [`beads:${c.seq}`] };
    units.push(unit);
    creations.set(c.task, { seq: c.seq, unit });
    const heldFrom = Math.min(...ids.flatMap((id) => since.get(id) ?? []));
    // beads times are whole seconds: inside the second of the first evidence, the event order tells
    // whether the create came before the first write that shows a worker holding the EPIC
    const heldSeq = beads.find((b) => ids.includes(b.task) && isWorker(b.assignee))?.seq;
    const sameSecond = second(at) === second(heldFrom) && heldSeq !== undefined && link < heldSeq;
    if (at < second(heldFrom) || sameSecond) {
      // before the EPIC was first held: part of its first dispatch (none: it counts itself)
      const lead = handovers.find((h) => find(h.unit).epic === epic);
      if (lead) absorb(lead.unit, unit);
      continue;
    }
    const lead = handovers.find((h) =>
      h.task === c.task && h.at >= second(c.at) && find(h.unit).epic === epic
    );
    const start = startOf(c.task, c.at);
    if (lead && (!start || start.at >= second(lead.at))) absorb(unit, lead.unit);
  }

  // ---- (d) words, and every other write of the orchestrator -------------------------------
  const excludedAutomatic: { ref: string; epic: string; task: string }[] = [];
  for (const e of beads) {
    if (e.op === "create") continue;
    // the write that moves a task out of a held subtree is still a write on that subtree
    const epic = [e.seq, e.seq - 1]
      .map((seq) => countingEpic(chainAtSeq(e.task, seq), since))
      .find((id) => id !== undefined && since.has(id));
    if (epic === undefined) continue;
    if (e.op === "comment" && AUTOMATIC.test(e.comment!)) {
      excludedAutomatic.push({ ref: `beads:${e.seq}`, epic, task: e.task });
      continue;
    }
    const list = () =>
      unattributed.push({ ref: `beads:${e.seq}`, epic, task: e.task, actor: e.actor });
    if (e.actor === null || !orch.has(e.actor)) {
      // a worker's write is not support; who wrote an unnamed comment cannot be told
      if (e.op === "comment" && !workersOwn(e)) list();
      continue;
    }
    const taken = takebacks.get(e.seq);
    if (taken && e.op !== "comment") {
      const { sources } = find(taken);
      if (!sources.includes(`beads:${e.seq}`)) sources.push(`beads:${e.seq}`);
      continue;
    }
    const handover = handovers.findLast((h) => {
      if (h.task !== e.task) return false;
      const next = dispatchesOf(h.task, h.at).find((n) => n.at > h.at)?.at;
      const { start, end } = windowOf(h.task, h.at, h.to, next);
      if (end !== undefined && e.seq >= end) return false;
      // a comment is folded only between the dispatch and a start the records show, and only
      // while the task is held by the dispatch's target or by nobody
      if (e.op === "comment") {
        return e.at >= second(h.at) && !!start && e.seq < start.seq &&
          (e.assignee === "" || e.assignee === h.to);
      }
      if (start && e.seq >= start.seq) return false;
      // with no start seen, a write is part of the dispatch only for a short time
      if (!start && e.at > h.at + HANDOFF_MS) return false;
      return (!!start && e.at >= second(h.at)) ||
        (e.assignee === h.to && e.at >= h.at - HANDOFF_MS);
    });
    if (handover) {
      find(handover.unit).sources.push(`beads:${e.seq}`);
      continue;
    }
    const creation = creations.get(e.task);
    if (creation && e.seq > creation.seq) {
      // a creation takes in its first dispatch, so its window ends at the second one at the latest
      const from = byTask.get(e.task)![0].at;
      const { start, end } = windowOf(e.task, from, undefined, dispatchesOf(e.task, from)[1]?.at);
      const open = !(end !== undefined && e.seq >= end) && !isWorker(e.assignee) &&
        (e.op === "comment" || e.at <= creation.unit.at + HANDOFF_MS);
      if (start ? e.seq < start.seq : open) {
        find(creation.unit).sources.push(`beads:${e.seq}`);
        continue;
      }
    }
    if (e.op !== "comment") list();
    else if (isWorker(e.assignee) && e.status !== "closed") {
      units.push({
        kind: "words",
        epic,
        task: e.task,
        at: e.at,
        sources: [`beads:${e.seq}`],
      });
    } else if (statusAt(epic, e.seq) !== "closed") list();
  }

  // ---- PLAN and automatic notifies: listed per EPIC, not counted --------------------------
  const plan = new Map<string, number>();
  const notify = new Map<string, number>();
  let notifyWithoutEpic = 0;
  const bump = (m: Map<string, number>, k: string) => m.set(k, (m.get(k) ?? 0) + 1);
  for (const e of events) {
    if (e.type === "issued" && e.kind === "PLAN" && !never.has(e.id)) {
      const epic = (e.input as { epic?: unknown } | null)?.epic;
      if (typeof epic === "string" && epic) {
        bump(plan, countingEpic(epicChain(epic, Date.parse(e.issued_at)), since)!);
      }
    } else if (e.type === "delivery" && e.channel === "notify") {
      const task = e.decision?.split(" ")[1];
      const at = Date.parse(e.delivered_at);
      const key = task ? countingEpic(chainAtTime(task, at), since) : undefined;
      if (key) bump(notify, key);
      else notifyWithoutEpic++;
    }
  }

  // ---- totals -----------------------------------------------------------------------------
  for (const t of dispatched) {
    if (beads.length > 0 && !byTask.has(t)) {
      problems.push(`the dispatched task ${t} does not appear`);
    }
  }
  for (const id of since.keys()) {
    if (beads.length > 0 && !byTask.has(id) && !dispatched.has(id)) {
      problems.push(`the worker-held id ${id} does not appear`);
    }
  }
  // an export taken before the last recorded write (or cut off at its end) is partial
  const lastWrite = events.reduce(
    (max, e) =>
      e.type === "exec" && e.ok && STORE_WRITE.test(e.command)
        ? Math.max(max, Date.parse(e.at) || 0)
        : max,
    0,
  );
  const lastEvent = beads.reduce((max, e) => Math.max(max, e.at), 0);
  if (beads.length > 0 && lastEvent < lastWrite - EXPORT_TOLERANCE_MS) {
    problems.push("the latest event is older than the latest write recorded in L1");
  }
  // an EPIC held by a worker, or above or below one, whose type or own parent changed after the
  // hold: what counted against it at each time is not relied on, so R11(3) is unknown (a count of
  // 4 or more still fails)
  const aboveEver = (id: string): Set<string> => {
    const seen = new Set<string>();
    const todo = [id];
    for (let x = todo.pop(); x !== undefined; x = todo.pop()) {
      for (const { parent } of parents.get(x) ?? []) {
        if (parent !== undefined && !seen.has(parent)) {
          seen.add(parent);
          todo.push(parent);
        }
      }
    }
    return seen;
  };
  const heldEpics = [...since.keys()].filter((id) => types.get(id) === "epic");
  for (const [id, rows] of byTask) {
    if (types.get(id) !== "epic") continue;
    const above = aboveEver(id);
    const heldAt = Math.min(
      ...heldEpics.filter((h) => h === id || above.has(h) || aboveEver(h).has(id))
        .map((h) => since.get(h)!),
    );
    const retyped = rows.filter((e, i) => i > 0 && e.type !== rows[i - 1].type);
    // the parent written in the second of the create is where it started, not a change
    const links = parents.get(id) ?? [];
    const moved = links.filter((p, i) => p.parent !== links[i - 1]?.parent && p.at > rows[0].at);
    const changed = [...retyped, ...moved].filter((c) => c.at >= second(heldAt))
      .sort((a, b) => a.seq - b.seq)[0];
    if (changed) {
      problems.push(
        `EPIC ${id}: issue_type or parent changed after it was held (seq ${changed.seq})`,
      );
    }
  }
  const complete = problems.length === 0;
  const live = units.filter((u) => !u.into);
  const keys = new Set([
    ...live.map((u) => u.epic),
    // an EPIC later moved under another still owns what was recorded against it then
    ...unattributed.map((u) => u.epic),
    ...excludedAutomatic.map((u) => u.epic),
    ...[...since.keys()].filter((id) => types.get(id) === "epic").map((id) =>
      countingEpic(epicChain(id, Infinity), since)!
    ),
  ]);
  const leftOut: { epic: string; count: number; reason: string }[] = [];
  const namedButHeld: string[] = [];
  for (const epic of new Set(input.containerEpics ?? [])) {
    if (since.has(epic)) {
      namedButHeld.push(epic);
      continue;
    }
    leftOut.push({
      epic,
      count: live.filter((u) => u.epic === epic).length,
      reason: "named with --container-epic and never held by a worker",
    });
    keys.delete(epic);
  }
  const epics: Record<string, EpicSupport> = {};
  for (const epic of [...keys].sort()) {
    const own = live.filter((u) => u.epic === epic).sort((a, b) => a.at - b.at);
    const held = since.has(epic);
    const declared = input.declared?.get(epic);
    const total = own.length + (declared ?? 0);
    const reasons = [
      ...(held && declared === undefined
        ? ["no --unrecorded-support declaration for this held EPIC"]
        : []),
      ...(complete ? [] : ["the beads events are incomplete"]),
    ];
    const unknown = total <= SUPPORT_LIMIT && reasons.length > 0;
    const mine = (list: { epic: string }[]) => list.filter((u) => u.epic === epic).length;
    epics[epic] = {
      held,
      recorded: own.length,
      declared: declared ?? "not declared",
      total,
      value: total > SUPPORT_LIMIT ? "fail" : unknown ? "unknown" : "pass",
      units: own.map(({ kind, task, sources }) => ({ kind, task, sources })),
      plan: plan.get(epic) ?? 0,
      notify: notify.get(epic) ?? 0,
      unattributed: mine(unattributed),
      excludedAutomatic: mine(excludedAutomatic),
      ...(unknown ? { unknownBecause: "unknown: " + reasons.join("; ") } : {}),
    };
  }
  const all = Object.values(epics);
  const over = Object.keys(epics).filter((k) => epics[k].value === "fail");
  const ignored = [...(input.declared?.keys() ?? [])].filter((k) => !keys.has(k));
  // declared support that no counted EPIC takes (a left-out container is excluded on purpose)
  const lost = ignored.some((k) =>
    input.declared!.get(k)! > 0 && !leftOut.some((l) => l.epic === k)
  );
  const value: "pass" | "fail" | "unknown" = over.length > 0
    ? "fail"
    : !complete || lost || unrecorded.length > 0 || all.length === 0 ||
        all.some((e) => e.value !== "pass")
    ? "unknown"
    : "pass";
  return {
    value,
    epics,
    over,
    unrecorded,
    noEpic,
    leftOut,
    namedButHeld,
    unattributed: unattributed.filter((u) => keys.has(u.epic)),
    excludedAutomatic: excludedAutomatic.filter((u) => keys.has(u.epic)),
    ignoredDeclarations: ignored,
    planPerEpic: Object.fromEntries(plan),
    notifyPerEpic: Object.fromEntries(notify),
    notifyWithoutEpic,
    beadsEvents: { complete, problems: problems.slice(0, 20) },
  };
}
