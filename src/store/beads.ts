// Beads-backed task store: shells out to `bd --json`.
//
// The database is chosen ONLY by the explicit `beadsDir` constructor argument,
// which is passed to the child process as BEADS_DIR. The parent's own
// BEADS_DIR is never read, written or consulted; the child gets ours instead.

import { applyTask, type TaskAction, violatedInvariants } from "../core/task.ts";

/**
 * Transitions this store writes: the worker's one-task flow and the orchestrator's `handoff`,
 * `release` and `takeback` (the day start's S8 gives the task of a gone holder back with `release`).
 */
const WRITABLE: ReadonlySet<string> = new Set([
  "start",
  "unblock",
  "block",
  "close",
  "handoff",
  "release",
  "takeback",
]);
import type { AncestorInfo, DispatchTask, Holder } from "../dispatch/types.ts";
import { META_REQUEST_REF } from "../request/fields.ts";
import {
  type ApplyOptions,
  type ApplyOutcome,
  type ChildInfo,
  type ChildSpec,
  type Dependent,
  InvariantError,
  type TaskStore,
  type TaskView,
} from "./port.ts";
import {
  allBlockers,
  type BeadsIssue,
  DEFAULT_ORCHESTRATOR,
  DEFAULT_USER,
  type Identity,
  META_PLAN,
  META_PLAN_PENDING,
  META_WAKE_TO,
  openBlockers,
  parseListIds,
  parseShow,
  planUpdate,
  toTaskState,
} from "./beads_parse.ts";

/** True when the issue is linked to a request (`request_ref` metadata). */
const isRequestLinked = (i: BeadsIssue): boolean => {
  const ref = i.metadata[META_REQUEST_REF];
  return typeof ref === "string" && ref !== "";
};

export interface BdResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Runs `bd` with the given args, BEADS_DIR and (optionally) BEADS_ACTOR; replaceable in tests. */
export type BdRunner = (args: string[], beadsDir: string, actor?: string) => Promise<BdResult>;

/** The only variables a child `bd` may inherit from the parent. */
const INHERITED_ENV = ["PATH", "HOME"] as const;

/**
 * The complete environment of a child `bd`: an allowlist (PATH, HOME from the parent) plus
 * BEADS_DIR and BEADS_ACTOR for this child only. Every other BEADS_* / BD_* variable of the
 * parent is dropped, so no ambient selector can point the child at a different database.
 */
export function bdEnv(
  beadsDir: string,
  actor: string | undefined,
  parentEnv: (name: string) => string | undefined = (n) => {
    try {
      return Deno.env.get(n);
    } catch {
      return undefined;
    }
  },
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const k of INHERITED_ENV) {
    const v = parentEnv(k);
    if (v !== undefined) env[k] = v;
  }
  env.BEADS_DIR = beadsDir;
  if (actor) env.BEADS_ACTOR = actor;
  return env;
}

export const defaultRunner: BdRunner = async (args, beadsDir, actor) => {
  const out = await new Deno.Command("bd", {
    args: [...args, "--json"],
    clearEnv: true,
    env: bdEnv(beadsDir, actor),
    stdin: "null",
    stdout: "piped",
    stderr: "piped",
  }).output();
  const dec = new TextDecoder();
  return { code: out.code, stdout: dec.decode(out.stdout), stderr: dec.decode(out.stderr) };
};

export interface BeadsStoreOptions {
  /** Explicit beads directory (the `.beads` dir); required, never inferred. */
  beadsDir: string;
  /** The acting session: AgentA in the model. */
  session: string;
  userName?: string;
  orchestratorName?: string;
  runner?: BdRunner;
}

/** bd exit code for a stale --if-status/--if-assignee guard. */
const EXIT_STALE_GUARD = 13;

export class BeadsStore implements TaskStore {
  readonly #dir: string;
  readonly #id: Identity;
  readonly #run: BdRunner;

  constructor(opts: BeadsStoreOptions) {
    if (!opts.beadsDir || !opts.beadsDir.startsWith("/")) {
      throw new Error(
        "BeadsStore needs an explicit absolute beadsDir; it never falls back to BEADS_DIR",
      );
    }
    if (!opts.session) throw new Error("BeadsStore needs the acting session name");
    this.#dir = opts.beadsDir;
    this.#id = {
      session: opts.session,
      user: opts.userName ?? DEFAULT_USER,
      orchestrator: opts.orchestratorName ?? DEFAULT_ORCHESTRATOR,
    };
    this.#run = opts.runner ?? defaultRunner;
  }

  async #bd(args: string[]): Promise<BdResult> {
    return await this.#run(args, this.#dir, this.#id.session);
  }

  async #bdOk(args: string[]): Promise<string> {
    const r = await this.#bd(args);
    if (r.code !== 0) {
      throw new Error(
        `bd ${args[0]} failed (exit ${r.code}): ${r.stderr.trim() || r.stdout.trim()}`,
      );
    }
    return r.stdout;
  }

  #view(issue: BeadsIssue): TaskView {
    return {
      id: issue.id,
      title: issue.title,
      state: toTaskState(issue, this.#id),
      openBlockers: openBlockers(issue),
      allBlockers: allBlockers(issue),
      ...(issue.type ? { type: issue.type } : {}),
      ...(issue.commentCount !== undefined ? { commentCount: issue.commentCount } : {}),
    };
  }

  async #showAll(ids: string[]): Promise<BeadsIssue[]> {
    if (ids.length === 0) return [];
    return parseShow(await this.#bdOk(["show", ...ids]));
  }

  async #showOne(id: string): Promise<BeadsIssue | null> {
    const r = await this.#bd(["show", id]);
    if (r.code !== 0) {
      if (/not found|no issues found/i.test(r.stderr + r.stdout)) return null;
      throw new Error(`bd show failed (exit ${r.code}): ${r.stderr.trim()}`);
    }
    const issues = parseShow(r.stdout);
    return issues.find((i) => i.id === id) ?? null;
  }

  async listSessionTasks(): Promise<TaskView[]> {
    // Assigned to the session, plus PARKED for it: a task its `defer` left unassigned with
    // `wake_to` = the session (an epic too). Those are held (a wake source) though no assignee names
    // the session; callers must not treat them as actionable (see isParked in core/decide.ts).
    const session = this.#id.session;
    const ids = [
      ...parseListIds(await this.#bdOk(["list", "--assignee", session, "--limit", "0"])),
      ...parseListIds(
        await this.#bdOk([
          "list",
          "--metadata-field",
          `${META_WAKE_TO}=${session}`,
          "--limit",
          "0",
        ]),
      ),
    ];
    const issues = await this.#showAll([...new Set(ids)]);
    return issues
      .filter((i) =>
        i.status !== "closed" &&
        (i.assignee === session || (i.assignee === "" && i.metadata[META_WAKE_TO] === session))
      )
      .map((i) => this.#view(i));
  }

  async getTask(id: string): Promise<TaskView | null> {
    const issue = await this.#showOne(id);
    return issue ? this.#view(issue) : null;
  }

  #holder(assignee: string): Holder {
    if (!assignee) return "none";
    if (assignee === this.#id.user) return "user";
    if (assignee === this.#id.orchestrator) return "orchestrator";
    return "worker";
  }

  /** The ancestors of `issue`, parent first; a cycle or a depth over 16 ends the chain. */
  async #chain(issue: BeadsIssue, known: Map<string, BeadsIssue>): Promise<AncestorInfo[]> {
    const out: AncestorInfo[] = [];
    const seen = new Set([issue.id]);
    let parent = issue.parent;
    while (parent && !seen.has(parent) && out.length < 16) {
      seen.add(parent);
      let p = known.get(parent) ?? null;
      if (!p) {
        p = await this.#showOne(parent);
        if (p) known.set(parent, p);
      }
      if (!p) break;
      out.push({
        id: p.id,
        type: p.type,
        status: toTaskState(p, this.#id).status,
        holder: this.#holder(p.assignee),
        assignee: p.assignee,
        labels: p.labels,
        ...(isRequestLinked(p) ? { requestLinked: true } : {}),
      });
      parent = p.parent;
    }
    return out;
  }

  async #dispatchTask(issue: BeadsIssue, known: Map<string, BeadsIssue>): Promise<DispatchTask> {
    return {
      id: issue.id,
      title: issue.title,
      type: issue.type,
      status: toTaskState(issue, this.#id).status,
      holder: this.#holder(issue.assignee),
      assignee: issue.assignee,
      labels: issue.labels,
      ...(issue.priority !== undefined ? { priority: issue.priority } : {}),
      openBlockers: openBlockers(issue),
      chain: await this.#chain(issue, known),
      // a child a PLAN action made: dispatched even under an EPIC a worker holds (its owner's plan)
      ...(typeof issue.metadata[META_PLAN] === "string" ? { planned: true } : {}),
      // linked to a request by `baton request plan`: work for a user request (never throttled)
      ...(isRequestLinked(issue) ? { requestLinked: true } : {}),
    };
  }

  async listUnassignedOpen(): Promise<DispatchTask[]> {
    // Unassigned Blocked tasks too: a reason-2 retire releases a blocked task and keeps its status,
    // and nobody else would ever unblock it. The dispatch unblocks one whose blockers are closed
    // before the handoff; one with an open blocker is listed but not eligible.
    const ids = [
      ...parseListIds(await this.#bdOk(["list", "--status", "open", "--limit", "0"])),
      ...parseListIds(await this.#bdOk(["list", "--status", "blocked", "--limit", "0"])),
    ];
    const issues = await this.#showAll([...new Set(ids)]);
    const known = new Map(issues.map((i) => [i.id, i]));
    const out: DispatchTask[] = [];
    for (const i of issues) {
      if ((i.status === "open" || i.status === "blocked") && i.assignee === "") {
        out.push(await this.#dispatchTask(i, known));
      }
    }
    return out;
  }

  async getDispatchTask(id: string): Promise<DispatchTask | null> {
    const issue = await this.#showOne(id);
    return issue ? await this.#dispatchTask(issue, new Map([[issue.id, issue]])) : null;
  }

  async getDependents(id: string): Promise<Dependent[] | null> {
    const r = await this.#bd(["show", id, "--include-dependents"]);
    if (r.code !== 0) {
      if (/not found|no issues found/i.test(r.stderr + r.stdout)) return null;
      throw new Error(`bd show failed (exit ${r.code}): ${r.stderr.trim()}`);
    }
    const issue = parseShow(r.stdout).find((i) => i.id === id);
    return issue ? issue.dependents ?? [] : null;
  }

  async listChildren(epic: string): Promise<ChildInfo[] | null> {
    if (!(await this.#showOne(epic))) return null;
    const ids = parseListIds(
      await this.#bdOk(["list", "--parent", epic, "--all", "--limit", "0"]),
    );
    const issues = await this.#showAll([...new Set(ids)]);
    // (`list --parent` filters children; a row whose parent is another task is never one of them)
    return issues.filter((i) => i.parent === epic).map((i) => ({
      id: i.id,
      status: i.status,
      closed: i.status === "closed",
      ...(i.externalRef ? { externalRef: i.externalRef } : {}),
      ...(typeof i.metadata[META_PLAN] === "string"
        ? { plan: i.metadata[META_PLAN] as string, planned: true }
        : typeof i.metadata[META_PLAN_PENDING] === "string"
        ? { plan: i.metadata[META_PLAN_PENDING] as string, planned: false }
        : {}),
      blockers: allBlockers(i),
      assignee: i.assignee ?? "",
      labels: i.labels ?? [],
    })).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  }

  async createChild(epic: string, spec: ChildSpec): Promise<string> {
    const out = await this.#bdOk([
      "create",
      "--title",
      spec.title,
      "--description",
      spec.description,
      "--parent",
      epic,
      "--no-inherit-labels",
      ...(spec.labels && spec.labels.length > 0 ? ["--labels", spec.labels.join(",")] : []),
      "--metadata",
      // pending only: `baton_plan` (what makes a child dispatchable) is set by markPlanned
      JSON.stringify({ [META_PLAN_PENDING]: spec.plan }),
    ]);
    const data: unknown = JSON.parse(out);
    const row = Array.isArray(data) ? data[0] : data;
    const id =
      typeof row === "object" && row !== null && typeof (row as { id?: unknown }).id === "string"
        ? (row as { id: string }).id
        : undefined;
    if (!id) throw new Error("unexpected bd output: the created issue has no id");
    // read back: a child that is not open, unassigned and under this epic is refused (fail closed)
    const made = await this.#showOne(id);
    if (!made || made.parent !== epic || made.status !== "open" || made.assignee !== "") {
      throw new Error(`the created child ${id} is not an open, unassigned child of ${epic}`);
    }
    return id;
  }

  async markPlanned(id: string, mark: string): Promise<void> {
    const issue = await this.#showOne(id);
    if (!issue) throw new Error(`task ${id} not found`);
    if (issue.metadata[META_PLAN] === mark) return;
    await this.#bdOk(["update", id, "--set-metadata", `${META_PLAN}=${mark}`]);
    const after = await this.#showOne(id);
    if (after?.metadata[META_PLAN] !== mark) {
      throw new Error(`the plan mark of ${id} could not be written`);
    }
  }

  async addBlocker(child: string, blocker: string): Promise<void> {
    const issue = await this.#showOne(child);
    if (!issue) throw new Error(`task ${child} not found`);
    if (allBlockers(issue).includes(blocker)) return;
    await this.#bdOk(["dep", "add", child, blocker]);
  }

  async apply(id: string, action: TaskAction, opts: ApplyOptions = {}): Promise<ApplyOutcome> {
    const issue = await this.#showOne(id);
    if (!issue) return { ok: false, reason: `task ${id} not found` };
    const cur = toTaskState(issue, this.#id);

    if (action.name === "blockers_close") {
      return {
        ok: false,
        reason: "blockers_close is derived from the blocker's status, not written",
      };
    }
    // Only the transitions the worker flow, the dispatch and the day start need are written; the
    // others have side effects beads does not model yet (ask_user's confirmation task).
    if (!WRITABLE.has(action.name)) {
      return { ok: false, reason: `${action.name} is not implemented in the beads store yet` };
    }
    // handoff names the receiving worker: only the acting session (AgentA) has a name here, so
    // the store for a dispatch is built for the target worker.
    if (action.name === "handoff" && action.params.to !== "AgentA") {
      return { ok: false, reason: "handoff: the target must be the acting session (AgentA)" };
    }
    // takeback names the new holder the same way: only the acting session can be named.
    if (action.name === "takeback" && action.params.to !== "AgentA") {
      return { ok: false, reason: "takeback: the target must be the acting session (AgentA)" };
    }
    // release is the orchestrator's give-back of a task whose holder is gone: the task returns to
    // the unassigned open queue. The only other release the model has is the holder's own, which
    // no flow of this store runs, so anything but `Orch` with a gone holder is refused here.
    if (
      action.name === "release" && !(action.params.actor === "Orch" && action.params.holder_gone)
    ) {
      return { ok: false, reason: "release: only the orchestrator, for a holder that is gone" };
    }
    // The caller read the holder it means to take the task from: another holder now is a stale
    // read, nothing is written (the guard of the write itself is the assignee read just below).
    if (opts.expectAssignee !== undefined && issue.assignee !== opts.expectAssignee) {
      return {
        ok: false,
        stale: true,
        reason:
          `task ${id} is held by "${issue.assignee}", not "${opts.expectAssignee}"; nothing was written`,
      };
    }
    // A task another tool left inconsistent is never written to: refuse, read-only.
    const already = violatedInvariants(cur);
    if (already.length > 0) {
      return { ok: false, reason: `task ${id} already violates ${already.join(",")}; not written` };
    }
    if (action.name === "block") {
      if (!opts.blocker) return { ok: false, reason: "block needs a blocker task id" };
      if (opts.blocker === id) return { ok: false, reason: "a task cannot block itself" };
      const blocker = await this.#showOne(opts.blocker);
      if (!blocker) return { ok: false, reason: `blocker ${opts.blocker} not found` };
      if (blocker.status === "closed") {
        return { ok: false, reason: `blocker ${opts.blocker} is already closed` };
      }
    }

    const res = applyTask(cur, action);
    if (!res.ok) return { ok: false, reason: res.reason };

    const plan = planUpdate(issue, cur, res.state, this.#id, opts.deferUntil);
    if (!plan.empty) {
      const w = await this.#bd(plan.args);
      if (w.code === EXIT_STALE_GUARD) {
        return {
          ok: false,
          stale: true,
          reason: `task ${id} changed concurrently; nothing was written`,
        };
      }
      if (w.code !== 0) throw new Error(`bd update failed (exit ${w.code}): ${w.stderr.trim()}`);
    }
    // block: the guarded status write comes first, so a concurrent change loses before any
    // dependency is added. If the dependency add then fails, the task is Blocked with no open
    // blocker (the model's own window: `block` is legal from Blocked, so a retry completes it,
    // and `unblock` is issued otherwise). A dependency that already exists is not added twice.
    if (action.name === "block" && !allBlockers(issue).includes(opts.blocker!)) {
      await this.#bdOk(["dep", "add", id, opts.blocker!]);
    }

    // Re-read and verify; fail closed.
    const after = await this.#showOne(id);
    if (!after) throw new InvariantError(id, [], "task vanished after write");
    const got = toTaskState(after, this.#id);
    const want = res.state;
    const wrong = ([
      "status",
      "assignee",
      "started",
      "needs_reply",
      "user_feedback",
      "wake_to",
      "snoozed",
    ] as const)
      .filter((k) => got[k] !== want[k]);
    const violated = violatedInvariants(got);
    if (wrong.length > 0 || violated.length > 0) {
      throw new InvariantError(
        id,
        violated,
        wrong.length
          ? `fields differ from the model result: ${wrong.join(",")}`
          : "invariant violation",
      );
    }
    return { ok: true, view: this.#view(after) };
  }
}
