// Parsing of `bd ... --json` output and the mapping between beads fields and
// the task model of src/core/task.ts. Pure: no process spawning here, so it is
// tested directly against real outputs saved under src/store/testdata/.
//
// Mapping (model field <- beads):
//   status        <- status: open hooked in_progress blocked deferred closed
//   assignee      <- assignee, relative to the acting session (see toWho)
//   needs_reply   <- label `needs-reply`
//   user_feedback <- label `user-feedback`
//   started       <- metadata `status_started` ("true"/"false" or a boolean)
//   confirm_asked <- metadata `status_confirm_asked` (same form; default false)
//   wake_to       <- metadata `status_wake_to` (a session name, like assignee)
//   snoozed       <- status is deferred (a deferred task always has a date, E8)
//   open_blocker  <- a `blocks` dependency whose blocker is not closed
//   act/gone/rc/op (ghosts) are not stored; they read as their idle values.

import { INIT, type Status, type TaskState, type Who } from "../core/task.ts";

export const LABEL_NEEDS_REPLY = "needs-reply";
export const LABEL_USER_FEEDBACK = "user-feedback";
export const META_STARTED = "status_started";
export const META_CONFIRM_ASKED = "status_confirm_asked";
export const META_WAKE_TO = "status_wake_to";
/** Metadata `baton_plan` = `<plan hash>:<index>` on a child task that a PLAN action created. */
export const META_PLAN = "baton_plan";
/** Metadata `baton_plan_pending` = the same mark on a child of a plan that is not complete yet (not dispatchable). */
export const META_PLAN_PENDING = "baton_plan_pending";

export interface BeadsDependency {
  id: string;
  status: string;
  type: string;
}

export interface BeadsIssue {
  id: string;
  title: string;
  status: string;
  assignee: string;
  labels: string[];
  /** The priority (0 = highest ... 4), when bd says. */
  priority?: number;
  metadata: Record<string, unknown>;
  deferUntil?: string;
  dependencies: BeadsDependency[];
  /**
   * Issues that depend on this one, present only when `bd show --include-dependents` was asked
   * (`type` is the dependency type, `blocks` for a task this one blocks). bd leaves the assignee
   * out of this list.
   */
  dependents?: BeadsDependency[];
  /** The beads issue type (`task`, `epic`, `gate`, ...); "" when bd did not say. */
  type: string;
  /** The parent task id (`parent-child` dependency), if any. */
  parent?: string;
  /** The issue's `external_ref` (a child's PR URL, for example), when it has one. */
  externalRef?: string;
  /** The number of comments (`comment_count`), when bd says; a new one is a change on the task. */
  commentCount?: number;
}

/** Names that stand for the people-ish roles; every other assignee is a worker. */
export interface Identity {
  /** The acting session: AgentA. */
  session: string;
  user: string;
  orchestrator: string;
}

export const DEFAULT_USER = "user";
export const DEFAULT_ORCHESTRATOR = "orchestrator";

const STATUS_FROM_BEADS: Record<string, Status> = {
  open: "Open",
  hooked: "Hooked",
  in_progress: "InProgress",
  blocked: "Blocked",
  deferred: "Deferred",
  closed: "Closed",
};

export const STATUS_TO_BEADS: Record<Status, string> = {
  Open: "open",
  Hooked: "hooked",
  InProgress: "in_progress",
  Blocked: "blocked",
  Deferred: "deferred",
  Closed: "closed",
};

export function toWho(name: string | undefined, id: Identity): Who {
  if (!name) return "NoOne";
  if (name === id.session) return "AgentA";
  if (name === id.user) return "User";
  if (name === id.orchestrator) return "Orch";
  return "AgentB";
}

/** The real name for a Who the store can name; AgentB has none. */
export function fromWho(who: Who, id: Identity): string {
  switch (who) {
    case "NoOne":
      return "";
    case "AgentA":
      return id.session;
    case "User":
      return id.user;
    case "Orch":
      return id.orchestrator;
    case "AgentB":
      throw new Error("AgentB stands for any other worker and has no name to write");
  }
}

function asRecord(v: unknown, what: string): Record<string, unknown> {
  if (typeof v !== "object" || v === null || Array.isArray(v)) {
    throw new Error(`unexpected bd output: ${what} is not an object`);
  }
  return v as Record<string, unknown>;
}

function str(v: unknown, what: string): string {
  if (typeof v !== "string") throw new Error(`unexpected bd output: ${what} is not a string`);
  return v;
}

/**
 * Parse `bd show <id>... --json` (an array of issues). Dependencies are read
 * from the `show` shape: {id, status, dependency_type}. `bd list --json` rows
 * carry a different, status-less dependency shape and must not be used here.
 */
export function parseShow(text: string): BeadsIssue[] {
  const data: unknown = JSON.parse(text);
  if (!Array.isArray(data)) throw new Error("unexpected bd output: not an array");
  return data.map((raw) => {
    const o = asRecord(raw, "issue");
    const deps = Array.isArray(o.dependencies) ? o.dependencies : [];
    const toDep = (d: unknown, what: string) => {
      const dep = asRecord(d, what);
      return {
        id: str(dep.id, `${what} id`),
        status: str(dep.status, `${what} status`),
        type: str(dep.dependency_type, `${what} dependency_type`),
      };
    };
    const dependencies = deps.map((d) => toDep(d, "dependency"));
    return {
      ...(Array.isArray(o.dependents)
        ? { dependents: o.dependents.map((d) => toDep(d, "dependent")) }
        : {}),
      id: str(o.id, "id"),
      type: typeof o.issue_type === "string" ? o.issue_type : "",
      parent: typeof o.parent === "string"
        ? o.parent
        : dependencies.find((d) => d.type === "parent-child")?.id,
      title: typeof o.title === "string" ? o.title : "",
      status: str(o.status, "status"),
      assignee: typeof o.assignee === "string" ? o.assignee : "",
      labels: Array.isArray(o.labels)
        ? o.labels.filter((l): l is string => typeof l === "string")
        : [],
      ...(typeof o.priority === "number" && Number.isInteger(o.priority) && o.priority >= 0 &&
          o.priority <= 4
        ? { priority: o.priority }
        : {}),
      metadata: typeof o.metadata === "object" && o.metadata !== null && !Array.isArray(o.metadata)
        ? o.metadata as Record<string, unknown>
        : {},
      deferUntil: typeof o.defer_until === "string" ? o.defer_until : undefined,
      ...(typeof o.external_ref === "string" && o.external_ref
        ? { externalRef: o.external_ref }
        : {}),
      dependencies,
      ...(typeof o.comment_count === "number" && Number.isInteger(o.comment_count)
        ? { commentCount: o.comment_count }
        : {}),
    };
  });
}

/** Ids from `bd list --json`. */
export function parseListIds(text: string): string[] {
  const data: unknown = JSON.parse(text);
  if (!Array.isArray(data)) throw new Error("unexpected bd output: not an array");
  return data.map((raw) => str(asRecord(raw, "row").id, "id"));
}

function metaBool(m: Record<string, unknown>, key: string): boolean {
  const v = m[key];
  if (v === true || v === "true") return true;
  if (v === false || v === "false" || v === undefined || v === null) return false;
  throw new Error(`metadata ${key} is neither a boolean nor "true"/"false": ${JSON.stringify(v)}`);
}

export function openBlockers(issue: BeadsIssue): string[] {
  return issue.dependencies.filter((d) => d.type === "blocks" && d.status !== "closed").map((d) =>
    d.id
  );
}

export function allBlockers(issue: BeadsIssue): string[] {
  return issue.dependencies.filter((d) => d.type === "blocks").map((d) => d.id);
}

/** Beads issue -> model state. Throws on a status the model does not know. */
export function toTaskState(issue: BeadsIssue, id: Identity): TaskState {
  const status = STATUS_FROM_BEADS[issue.status];
  if (!status) throw new Error(`task ${issue.id}: unknown beads status "${issue.status}"`);
  const wake = issue.metadata[META_WAKE_TO];
  return {
    ...INIT,
    status,
    assignee: toWho(issue.assignee, id),
    needs_reply: issue.labels.includes(LABEL_NEEDS_REPLY),
    open_blocker: openBlockers(issue).length > 0,
    started: metaBool(issue.metadata, META_STARTED),
    user_feedback: issue.labels.includes(LABEL_USER_FEEDBACK),
    confirm_asked: metaBool(issue.metadata, META_CONFIRM_ASKED),
    snoozed: status === "Deferred",
    wake_to: toWho(typeof wake === "string" ? wake : undefined, id),
  };
}

export interface UpdatePlan {
  args: string[];
  /** True when nothing needs writing. */
  empty: boolean;
}

/**
 * The `bd update` arguments that turn `cur` into `next` (both model states of
 * the same task), guarded by the status and assignee that were read.
 */
export function planUpdate(
  issue: BeadsIssue,
  cur: TaskState,
  next: TaskState,
  id: Identity,
  deferUntil?: string,
): UpdatePlan {
  const set: string[] = [];
  if (cur.status !== next.status) set.push("-s", STATUS_TO_BEADS[next.status]);
  if (cur.assignee !== next.assignee) set.push("-a", fromWho(next.assignee, id));
  if (cur.started !== next.started) set.push("--set-metadata", `${META_STARTED}=${next.started}`);
  if (cur.confirm_asked !== next.confirm_asked) {
    set.push("--set-metadata", `${META_CONFIRM_ASKED}=${next.confirm_asked}`);
  }
  if (cur.wake_to !== next.wake_to) {
    if (next.wake_to === "NoOne") set.push("--unset-metadata", META_WAKE_TO);
    else set.push("--set-metadata", `${META_WAKE_TO}=${fromWho(next.wake_to, id)}`);
  }
  if (cur.needs_reply !== next.needs_reply) {
    set.push(next.needs_reply ? "--add-label" : "--remove-label", LABEL_NEEDS_REPLY);
  }
  if (cur.user_feedback !== next.user_feedback) {
    set.push(next.user_feedback ? "--add-label" : "--remove-label", LABEL_USER_FEEDBACK);
  }
  if (cur.status !== "Deferred" && next.status === "Deferred") {
    if (!deferUntil) throw new Error("defer needs a deferUntil date");
    set.push("--defer", deferUntil);
  } else if (cur.status === "Deferred" && next.status !== "Deferred") {
    set.push("--defer", "");
  }
  if (set.length === 0) return { args: [], empty: true };
  return {
    args: [
      "update",
      issue.id,
      "--if-status",
      issue.status,
      "--if-assignee",
      issue.assignee,
      ...set,
    ],
    empty: false,
  };
}
