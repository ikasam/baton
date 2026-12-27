// `baton dispatch <task> --to <session> [--create --model <m> --cwd <dir>]` (spec §3.3 DISPATCH):
// the line the DISPATCH action prints. Validate, then (a) create the worker session, (b) write
// the `handoff` through the store, (c) record L6 and L1, (d) notify the worker (best-effort).
// All I/O arrives through `RunDispatchDeps`; the CLI wires them.

import { textHash } from "../audit/hash.ts";
import { acquireDirLock, type LockOptions } from "../log/lock.ts";
import { isGoneState, isLeavingState, type SessionRecord } from "../log/sessions.ts";
import type { RuntimeAdapter } from "../runtime/port.ts";
import type { DispatchTask, TaskStore } from "../store/port.ts";
import {
  epicOf,
  ineligibleReason,
  isLiveRuntime,
  ownerMayTake,
  taskEpicChain,
  validId,
} from "./decide.ts";
import { countingEpic } from "./held.ts";
import { type NotifyDeps, notifySession, workerDecision } from "./notify.ts";
import {
  dispatchCommand,
  epicBudget,
  epicDetail,
  holdsOnlyBlocked,
  readDispatchTask,
  readPolicy,
  recordedEpicChains,
} from "./view.ts";
import { readUsage, throttle } from "./usage.ts";
import type { StopReason } from "../core/actions.ts";

export interface RunDispatchDeps extends NotifyDeps {
  stateDir: string;
  beadsDir: string;
  registry: {
    get(id: string): Promise<SessionRecord | null>;
    upsert(rec: SessionRecord): Promise<void>;
    /** All registered sessions (the capacity count); absent in a build without it. */
    list?(): Promise<SessionRecord[]>;
  };
  makeStore(session: string): TaskStore;
  readStop(): Promise<StopReason | undefined>;
  runtime: RuntimeAdapter | undefined;
  writeFile(path: string, text: string): Promise<void>;
  /** Reads usage.json and dispatch-policy.json (default: the file system). */
  read?: (path: string) => Promise<string>;
  /** Lock options (tests inject the clock, liveness and wait bound; defaults suit production). */
  lock?: Omit<LockOptions, "dir" | "what">;
  /** A fresh UUID for a new worker's Claude session id (default `crypto.randomUUID`). */
  newUuid?(): string;
  /** The orchestrator's DISPATCH action this call executes, if one is open (marked started). */
  underAction?: { id: string; started: boolean };
}

export interface RunDispatchArgs {
  task: string;
  to: string;
  create?: boolean;
  model?: string;
  cwd?: string;
  /** The text of the bootstrap prompt of a new session (the exact `baton next` line). */
  bootstrap: string;
}

export interface RunDispatchResult {
  code: number;
  out: string[];
  err: string[];
}

const msg = (e: unknown) => e instanceof Error ? e.message : String(e);
/** The runtime state of a session; an unreadable one is `unknown` (counts as live). */
async function currentRuntime(deps: RunDispatchDeps, r: SessionRecord) {
  if (!deps.runtime) return "unknown" as const;
  try {
    return await deps.runtime.state(r.handle);
  } catch {
    return "unknown" as const;
  }
}
/** A lifecycle state dispatch bookkeeping never overwrites. */
const isTerminalState = isGoneState;

/** Names that are never worker sessions (the user and the orchestrator). */
const RESERVED_SESSIONS: ReadonlySet<string> = new Set(["user", "orchestrator", "orch"]);

export async function runDispatch(
  deps: RunDispatchDeps,
  a: RunDispatchArgs,
): Promise<RunDispatchResult> {
  // One dispatch at a time: the checks (idle, no active task, the EPIC budget), the create, the
  // handoff and the record of the dispatch run under one lock, because the store's guarded update
  // protects each task separately, not a worker's assignment slot nor the EPIC's budget that
  // other workers' dispatches consume. Dispatches are rare, so one lock for all is enough. An id
  // that fails validation is refused by the checks without taking the lock.
  if (!validId(a.to) || RESERVED_SESSIONS.has(a.to.toLowerCase())) {
    return await runDispatchLocked(deps, a);
  }
  let release: () => Promise<void>;
  try {
    release = await acquireDirLock({
      ...deps.lock,
      dir: `${deps.stateDir}/locks/dispatch.lock`,
      what: `dispatch of ${a.task}`,
    });
  } catch (e) {
    return {
      code: 1,
      out: [],
      err: [`baton: dispatch: could not take the lock for ${a.to} (${msg(e)}); nothing written`],
    };
  }
  try {
    return await runDispatchLocked(deps, a);
  } finally {
    await release();
  }
}

async function runDispatchLocked(
  deps: RunDispatchDeps,
  a: RunDispatchArgs,
): Promise<RunDispatchResult> {
  const out: string[] = [];
  const err: string[] = [];
  const fail = (m: string): RunDispatchResult => {
    err.push(`baton: ${m}`);
    return { code: 1, out, err };
  };

  // Ids reach a shell line and the store: a strict pattern, and never a name that is not a worker.
  if (!validId(a.task)) {
    return fail("dispatch: the task id may contain only letters, digits, '.', '_' and '-'");
  }
  if (!validId(a.to)) {
    return fail("dispatch: the session name may contain only letters, digits, '.', '_' and '-'");
  }
  if (RESERVED_SESSIONS.has(a.to.toLowerCase())) {
    return fail(`dispatch: ${a.to} is a reserved name, not a worker session`);
  }

  const store = deps.makeStore(a.to);
  if (!store.getDispatchTask) return fail("dispatch: this task store cannot read dispatch tasks");
  const info = await readDispatchTask(store, a.task);
  if (!info) return fail(`dispatch: task ${a.task} not found`);

  // Idempotent retry: a task already handed to that session. The handoff is never applied twice,
  // but a handoff that was applied and then lost a later write (the L1 exec, L6, the notify) is
  // completed: exactly the missing pieces are written. A fully recorded dispatch is a no-op.
  if (info.assignee === a.to && info.status !== "Closed" && info.status !== "Open") {
    const events = await deps.log.events();
    const execDone = events.some((e) =>
      e.type === "exec" && e.ok && e.session === a.to && e.command === dispatchCommand(a.task, a.to)
    );
    const l6 = await deps.registry.get(a.to);
    const l6Done = !l6 || l6.state === "working" || isTerminalState(l6.state);
    if (!execDone || !l6Done) {
      out.push(`ok: ${a.task} is already handed to ${a.to}; completing the missing records`);
    } else {
      out.push(`ok: ${a.task} is already handed to ${a.to}; nothing to do`);
    }
    return await finishDispatch(deps, a, info, out, err, execDone);
  }
  const why = ineligibleReason(info, (await readPolicy(deps.stateDir, deps.read)).scopeLabel);
  if (why) {
    return fail(
      `dispatch: ${a.task} is not an unassigned open dispatch-queue task (${why}); nothing written`,
    );
  }
  // A lifecycle stop (away, day_end, quota) that became active after the DISPATCH was printed
  // forbids a NEW dispatch: no session is created and no task changes hands. (The idempotent
  // recovery above is exempt: it only completes bookkeeping of a handoff already applied.)
  {
    let stop;
    try {
      stop = await deps.readStop();
    } catch (e) {
      return fail(`dispatch: the lifecycle state could not be read (${msg(e)}); nothing written`);
    }
    if (stop) return fail(`dispatch: a lifecycle stop is active; ${a.task} is not dispatched`);
  }
  // The throttle verdict is checked again at execution time: the usage reading may have crossed
  // a threshold since the DISPATCH was printed. Direct user requests are never throttled.
  {
    const usage = await readUsage(deps.stateDir, deps.clock(), deps.read);
    const policy = await readPolicy(deps.stateDir, deps.read);
    const t = throttle(usage, info, policy.fiveHourLimit);
    if (t.throttled) {
      return fail(`dispatch: ${a.task} is throttled (${t.reason}); nothing written`);
    }
    // R11(3): the EPIC's dispatch budget is checked again too (another dispatch may have used
    // the last slot since this line was printed); the lock above serializes the consumption.
    if (epicOf(info) !== undefined) {
      const events = await deps.log.events();
      // dispatching an EPIC itself (also by hand) gives it to a worker
      const budget = epicBudget(
        events,
        deps.clock(),
        policy,
        await recordedEpicChains(store, events),
        info.type === "epic" ? a.task : undefined,
      );
      const epic = countingEpic(taskEpicChain(info), budget.held)!;
      // dispatching a container EPIC itself (by hand) gives it to a worker: the lifetime limit
      const container = a.task !== epic && budget.containers.includes(epic);
      const n = (container ? budget.counts[epic] : budget.lifetime[epic]) ?? 0;
      if (n >= policy.epicLimit) {
        return fail(
          `dispatch: EPIC ${epic} already has ${n} dispatches ` +
            `${container ? "in the window" : "over its whole life"} ` +
            `(limit ${policy.epicLimit}); ${a.task} is not dispatched; nothing written`,
        );
      }
    }
  }
  if (a.create) {
    if (!a.model || !a.cwd) return fail("dispatch: --create needs --model and --cwd");
    if (!deps.runtime) {
      return fail("dispatch: this build has no runtime adapter to create a session");
    }
  }
  // The target, in BOTH modes (the adapter's create is idempotent per id and would hand back a
  // live session as is): a registered worker, idle, with no active task. Only an id that L6 does
  // not know may be created.
  const rec = await deps.registry.get(a.to);
  if (rec) {
    if (rec.role !== "worker") return fail(`dispatch: ${a.to} is not a worker session`);
    if (isGoneState(rec.state)) {
      return fail(`dispatch: worker session ${a.to} is ${rec.state}`);
    }
    // A planned worker has not received its bootstrap (it learns its session name and
    // directories only from it): only the bootstrap-delivering --create path may reuse it.
    if (rec.state === "planned" && !a.create) {
      return fail(
        `dispatch: worker session ${a.to} is planned (its bootstrap was not delivered); ` +
          `re-run the dispatch with --create so the bootstrap is delivered`,
      );
    }
    if (!deps.runtime) {
      return fail(`dispatch: cannot check that ${a.to} is idle (no runtime adapter)`);
    }
    let rt: string;
    try {
      rt = await deps.runtime.state(rec.handle);
    } catch (e) {
      return fail(`dispatch: the state of ${a.to} could not be read (${msg(e)}); nothing written`);
    }
    // A worker POSITIVELY gone (state read as absent or exited) may be recovered by `--create`:
    // the adapter's create replaces the gone session. A live non-idle worker is still refused,
    // and an unknown state is never treated as gone.
    const gone = a.create && (rt === "absent" || rt === "exited");
    if (rt !== "idle" && !gone) {
      return fail(`dispatch: worker session ${a.to} is ${rt}, not idle`);
    }
    let held;
    try {
      held = await store.listSessionTasks();
    } catch (e) {
      return fail(`dispatch: the tasks of ${a.to} could not be read (${msg(e)}); nothing written`);
    }
    // The owner of an EPIC may take a child its PLAN created while it holds nothing but that
    // EPIC (bt-rcq.41); any other active task refuses the handoff.
    if (held.length > 0 && !ownerMayTake(info, held)) {
      return fail(`dispatch: worker session ${a.to} already has ${held.length} active task(s)`);
    }
  } else if (!a.create) {
    return fail(`dispatch: ${a.to} is not a registered worker session`);
  }

  // Capacity (policy maxWorkers) is counted again under the lock before a session is created
  // or a gone one replaced: the cap may have been lowered, or other workers may have filled it,
  // since the line was printed. Reusing an already-live worker needs no free slot.
  if (a.create && deps.registry.list) {
    const policy = await readPolicy(deps.stateDir, deps.read);
    const rt = rec ? await currentRuntime(deps, rec) : "absent";
    const needsSlot = !rec || rt === "absent" || rt === "exited";
    if (needsSlot) {
      let live = 0;
      try {
        for (const r of await deps.registry.list()) {
          // a leaving session (rollover_requested / retiring) still occupies a slot while its runtime
          // is there
          if (
            r.role !== "worker" || r.id === a.to ||
            (isTerminalState(r.state) && !isLeavingState(r.state))
          ) continue;
          if (!isLiveRuntime(await currentRuntime(deps, r))) continue;
          // a worker holding only Blocked work does not count (bt-0nv); a leaving or unreadable
          // one still does
          if (!isLeavingState(r.state)) {
            try {
              if (holdsOnlyBlocked(await deps.makeStore(r.id).listSessionTasks())) continue;
            } catch { /* unreadable: counts as live */ }
          }
          live++;
        }
      } catch (e) {
        return fail(`dispatch: the live workers could not be counted (${msg(e)}); nothing written`);
      }
      if (live >= policy.maxWorkers) {
        return fail(
          `dispatch: ${live} live workers already (limit ${policy.maxWorkers}); ${a.to} is not ` +
            `created and ${a.task} is not dispatched; nothing written`,
        );
      }
    }
  }

  // (a) create the worker session. A failure here leaves nothing written.
  let created = false;
  if (a.create) {
    const promptFile = `${deps.stateDir}/prompts/${a.to}.txt`;
    try {
      await deps.writeFile(promptFile, a.bootstrap + "\n");
      // The Claude session id: a UUID allocated here (the baton name `w-1` is not one), kept in
      // L6 as `env.CLAUDE_SESSION_ID`, where the transcript lookup reads it. A retry keeps the id
      // the registered session already has.
      const claudeId = (rec?.env["CLAUDE_SESSION_ID"]) ??
        (deps.newUuid ?? (() => crypto.randomUUID()))();
      const bootstrapHash = await textHash(a.bootstrap);
      // Captured before create: the transcript turn written during create must not be earlier.
      const deliveredAt = deps.clock().toISOString();
      // The workspace the policy names (unset = the runtime's default): a worker belongs in its
      // project's workspace, not the orchestrator's.
      const workspace = (await readPolicy(deps.stateDir, deps.read)).workspace;
      const r = await deps.runtime!.create({
        id: a.to,
        cwd: a.cwd!,
        env: {
          BATON_HOME: deps.stateDir,
          BATON_BEADS_DIR: deps.beadsDir,
          CLAUDE_SESSION_ID: claudeId,
          // The writer of the worker's own `bd` writes; without it bd records the git user.
          BEADS_ACTOR: a.to,
        },
        model: a.model!,
        agent_definition: "",
        role: "worker",
        ...(workspace ? { workspace } : {}),
        promptFile,
      });
      created = true;
      // The adapter's create is idempotent: a retry after a delivered bootstrap answers `none`.
      // That is an already-bootstrapped worker only when L1 says this prompt was delivered.
      const alreadyBootstrapped = r.prompt === "none" && await bootstrapDelivered(
        deps,
        a.to,
        bootstrapHash,
      );
      if (alreadyBootstrapped) {
        out.push(`${a.to}: bootstrap prompt already delivered; continuing to the handoff`);
      } else if (r.prompt !== "delivered") {
        // The worker never saw its session name and dirs (they exist only in this prompt, later
        // notifies are the bare "run baton next"). Do NOT hand it the task: keep the session
        // registered, mark it `planned` (prompt pending, not free for a plain reuse), print the
        // failure and leave the task unassigned. Re-running this same line, once the session is
        // idle, re-delivers the pending prompt (the adapter's create is idempotent) and hands off.
        try {
          const cur = await deps.registry.get(a.to);
          if (cur) await deps.registry.upsert({ ...cur, role: "worker", state: "planned" });
        } catch { /* the failure below is what the caller needs */ }
        await logExec(deps, a, false, `bootstrap prompt not delivered (${r.prompt})`);
        return fail(
          `dispatch: the bootstrap prompt of ${a.to} was not delivered (${r.prompt}); the task ` +
            `${a.task} stays unassigned and the session stays registered; re-run the same ` +
            `line when ${a.to} is idle to deliver it and hand the task over`,
        );
      } else if (r.prompt === "delivered") {
        // Remember the delivery: a retry (handoff failed after this) sees `none` from the create.
        await deps.log.exec({
          id: deps.underAction?.id ?? null,
          session: a.to,
          command: `${BOOTSTRAP_DELIVERED} ${a.to} ${bootstrapHash}`,
          ok: true,
        });
        // The bootstrap prompt is a baton-delivered text: record it so the audit does not read
        // it as a human turn.
        await deps.log.delivery({
          id: deps.newId(),
          session: a.to,
          channel: "dispatch",
          text_hash: bootstrapHash,
          delivered_at: deliveredAt,
        });
      }
    } catch (e) {
      // A create that threw while delivering the bootstrap (a transport error) may have left the
      // record the adapter wrote before the prompt: the worker then never saw its session name
      // and dirs. A session this call newly created, or one already `planned`, is marked
      // `planned` so only the --create line (which re-delivers) can reuse it. A failure after
      // create returned (`created`) is not a delivery failure and is left alone.
      if (!created && (!rec || rec.state === "planned")) {
        try {
          const cur = await deps.registry.get(a.to);
          if (cur) await deps.registry.upsert({ ...cur, role: "worker", state: "planned" });
        } catch { /* the failure below is what the caller needs */ }
      }
      await logExec(deps, a, false, `create failed: ${msg(e)}`);
      return fail(`dispatch: creating session ${a.to} failed: ${msg(e)}; nothing else changed`);
    }
  }

  // (a2) a Blocked unassigned task (left by a reason-2 retire) whose blockers are closed is
  // unblocked first (the model's `unblock`, by the orchestrator: it returns to Open, unassigned).
  // If the handoff then fails, the task is an ordinary Open one in the queue.
  if (info.status === "Blocked") {
    let un;
    try {
      un = await store.apply(a.task, { name: "unblock", params: { actor: "Orch" } });
    } catch (e) {
      un = { ok: false as const, reason: msg(e) };
    }
    if (!un.ok) {
      await logExec(deps, a, false, `unblock refused: ${un.reason}`);
      return fail(
        `dispatch: unblocking ${a.task} before the handoff was refused: ${un.reason}` +
          (created ? `; the session ${a.to} stays registered and idle` : ""),
      );
    }
  }

  // (b) the guarded handoff write.
  let outcome;
  try {
    outcome = await store.apply(a.task, {
      name: "handoff",
      params: { actor: "Orch", to: "AgentA" },
    });
  } catch (e) {
    outcome = { ok: false as const, reason: msg(e) };
  }
  if (!outcome.ok) {
    await logExec(deps, a, false, `handoff refused: ${outcome.reason}`);
    return fail(
      `dispatch: handoff of ${a.task} to ${a.to} refused: ${outcome.reason}` +
        (created
          ? `; the session ${a.to} stays registered and idle (no task was handed to it)`
          : ""),
    );
  }

  out.push(`ok: ${a.task} is now ${outcome.view.state.status}, held by ${a.to}`);
  return await finishDispatch(deps, a, info, out, err, false);
}

/**
 * The bookkeeping after the handoff, in a crash-recoverable order: (c1) the L1 `dispatch` exec
 * (what the EPIC window counts), (c2) L6 -> working, (d) the notify. A failure of (c1) or (c2)
 * stops here with a non-zero code: re-running the same line takes the idempotent path and
 * completes what is missing. `execDone` skips (c1) when it is already recorded; the notify is
 * deduplicated by its decision key, so a retry never sends it twice.
 */
async function finishDispatch(
  deps: RunDispatchDeps,
  a: RunDispatchArgs,
  info: DispatchTask,
  out: string[],
  err: string[],
  execDone: boolean,
): Promise<RunDispatchResult> {
  const epic = epicOf(info);
  const retry = `the handoff of ${a.task} is applied; re-run the same line to finish the records`;
  if (!execDone) {
    try {
      await deps.log.exec({
        id: deps.underAction?.id ?? null,
        session: a.to,
        command: dispatchCommand(a.task, a.to),
        ok: true,
        detail: epic ? epicDetail(epic) : undefined,
      });
    } catch (e) {
      err.push(`baton: dispatch: recording the dispatch of ${a.task} failed: ${msg(e)}; ${retry}`);
      return { code: 1, out, err };
    }
  }
  try {
    const rec = await deps.registry.get(a.to);
    // A worker stopped, retired or retiring since the handoff keeps that lifecycle state.
    if (rec && rec.state !== "working" && !isTerminalState(rec.state)) {
      await deps.registry.upsert({ ...rec, role: "worker", state: "working" });
    }
  } catch (e) {
    err.push(`baton: dispatch: the L6 update for ${a.to} failed: ${msg(e)}; ${retry}`);
    return { code: 1, out, err };
  }

  // (d) notify, best-effort: a failed notify is logged and left for the next tick.
  try {
    const rec = await deps.registry.get(a.to);
    if (!rec) {
      out.push(`notify: ${a.to} is not registered; nothing sent`);
    } else {
      const d = await workerDecision(deps, a.to);
      const r = await notifySession(deps, rec, d);
      out.push(`notify ${a.to}: ${r.outcome}${"detail" in r ? ` (${r.detail})` : ""}`);
    }
  } catch (e) {
    out.push(`notify ${a.to}: failed (${msg(e)}); left for the next tick`);
  }
  return { code: 0, out, err };
}

/** The L1 exec command that records a delivered bootstrap prompt (session and prompt hash). */
const BOOTSTRAP_DELIVERED = "bootstrap_delivered";

/** Did an earlier create of `session` deliver this very bootstrap prompt (L1 exec event)? */
async function bootstrapDelivered(
  deps: RunDispatchDeps,
  session: string,
  hash: string,
): Promise<boolean> {
  const want = `${BOOTSTRAP_DELIVERED} ${session} ${hash}`;
  return (await deps.log.events()).some((e) =>
    e.type === "exec" && e.ok && e.session === session && e.command === want
  );
}

async function logExec(deps: RunDispatchDeps, a: RunDispatchArgs, ok: boolean, detail: string) {
  try {
    await deps.log.exec({
      id: deps.underAction?.id ?? null,
      session: a.to,
      command: dispatchCommand(a.task, a.to),
      ok,
      detail,
    });
  } catch { /* the failure itself is reported to the caller */ }
}
