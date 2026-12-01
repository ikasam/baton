// Beads-backed task store: shells out to `bd --json`.
//
// The database is chosen ONLY by the explicit `beadsDir` constructor argument,
// which is passed to the child process as BEADS_DIR. The parent's own
// BEADS_DIR is never read, written or consulted; the child gets ours instead.

import { applyTask, type TaskAction, violatedInvariants } from "../core/task.ts";

/** Transitions this store writes (the worker's one-task flow). */
const WRITABLE: ReadonlySet<string> = new Set(["start", "unblock", "block", "close"]);
import {
  type ApplyOptions,
  type ApplyOutcome,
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
  openBlockers,
  parseListIds,
  parseShow,
  planUpdate,
  toTaskState,
} from "./beads_parse.ts";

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
    const ids = parseListIds(
      await this.#bdOk(["list", "--assignee", this.#id.session, "--limit", "0"]),
    );
    const issues = await this.#showAll(ids);
    return issues.filter((i) => i.status !== "closed" && i.assignee === this.#id.session).map((i) =>
      this.#view(i)
    );
  }

  async getTask(id: string): Promise<TaskView | null> {
    const issue = await this.#showOne(id);
    return issue ? this.#view(issue) : null;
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
    // Only the transitions the worker flow needs are written; the others have side effects
    // beads does not model yet (ask_user's confirmation task) or need identities this port
    // cannot name (release, takeback, handoff).
    if (!WRITABLE.has(action.name)) {
      return { ok: false, reason: `${action.name} is not implemented in the beads store yet` };
    }
    // A task another tool left inconsistent is never written to: refuse, read-only.
    // One exception: a `block` that stopped after adding its dependency leaves an open
    // blocker on a task that is not Blocked yet (I4 only); retrying that same block completes it.
    let already = violatedInvariants(cur);
    if (
      action.name === "block" && already.length === 1 && already[0] === "I4" &&
      openBlockers(issue).includes(opts.blocker ?? "")
    ) already = [];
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
    // block: add the dependency first. If it fails nothing changed; the transient state (an
    // open blocker on a task not yet Blocked) is the model's own recoverable window. A
    // dependency that already exists (block is legal from Blocked) is not added twice.
    if (action.name === "block" && !allBlockers(issue).includes(opts.blocker!)) {
      await this.#bdOk(["dep", "add", id, opts.blocker!]);
    }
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
