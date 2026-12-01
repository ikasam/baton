// baton CLI (spec §3.1): `next`, `done`, `task start|unblock`.
//
//   baton next --as worker --session <name>
//   baton done <action-id> --result <value>
//   baton task start|unblock <task-id> --session <name>
//
// Where things live is always explicit: --beads-dir / env BATON_BEADS_DIR for
// the task store, --state-dir / env BATON_HOME (else $HOME/.local/state/baton)
// for L1/L6. The shell's BEADS_DIR is never consulted.

import { parseArgs } from "node:util";
import {
  acceptsResult,
  type Action,
  isTurnEnd,
  RESULT_BLOCKED_PREFIX,
  type StopReason,
} from "../core/actions.ts";
import { decide, decideOrchestrator, type WorkerView } from "../core/decide.ts";
import { handleReceiveDone } from "../request/done.ts";
import { newRequestCommand } from "../request/receive.ts";
import { RequestStore } from "../request/store.ts";
import { OTHER_HANDLED, pendingOther } from "../request/other.ts";
import { computeReport, type Policy, renderTable } from "../report/report.ts";
import { readTelemetry } from "../telemetry/otel.ts";
import { ActionLog, type ActionRecord, type Clock } from "../log/actions.ts";
import { readLifecycleStop } from "../log/lifecycle.ts";
import { defaultStateDir, SessionRegistry } from "../log/sessions.ts";
import { BeadsStore } from "../store/beads.ts";
import type { TaskStore } from "../store/port.ts";
import {
  type AuditDeps,
  AuditStore,
  type AuditSummary,
  firstActivityAfter,
  runAudit,
} from "../audit/audit.ts";
import { transcriptPathFor } from "../audit/transcript.ts";
import { FileTickState } from "../tick/state.ts";
import { openActionHolds } from "../tick/premise.ts";
import { CAN_NOT, closeStalls, updateStall } from "../tick/stall.ts";
import { type Notifier, runTick } from "../tick/tick.ts";
import type { RuntimeAdapter } from "../runtime/port.ts";
import { type AffectedDeps, notifyAffected, notifyOrchestrators } from "../dispatch/notify.ts";
import { runDispatch } from "../dispatch/run.ts";
import { describeUsage } from "../dispatch/usage.ts";
import { dispatchInput, loadDispatchView, readDispatchTask } from "../dispatch/view.ts";
import {
  DISPATCH_WAIT_REASONS,
  type DispatchView,
  WAIT_DISPATCH_UNAVAILABLE,
  WAIT_EPIC_LIMIT,
} from "../dispatch/types.ts";
import { ineligibleReason } from "../dispatch/decide.ts";
import { defaultRuntime } from "./runtime_default.ts";

export interface CliContext {
  out(line: string): void;
  err(line: string): void;
  /** Environment lookup; only BATON_HOME, BATON_BEADS_DIR and HOME are ever asked for. */
  env(name: string): string | undefined;
  clock: Clock;
  newId(): string;
  makeStore(opts: { beadsDir: string; session: string }): TaskStore;
  /**
   * The runtime adapter factory (create/send/state/notify), injected so tests use a fake. It
   * serves `dispatch`, the notify after a write and (when `makeNotifier` is absent) `tick`.
   */
  makeRuntime?(opts: { stateDir: string }): RuntimeAdapter;
  /** The working directory of a new worker session (default of `--cwd`). */
  cwd?(): string;
  /** Writes a file (the bootstrap prompt of a new worker); defaults to the filesystem. */
  writeFile?(path: string, text: string): Promise<void>;
  /** Overrides the notifier `tick` uses; by default it is the runtime from `makeRuntime`. */
  makeNotifier?(): Notifier;
  /** Reads a file the agent wrote (`--file`, `--supplied`); defaults to the filesystem. */
  readFile?(path: string): Promise<string>;
  /** The audit runner (tick, audit and the orchestrator's `next` refresh); defaults to `runAudit`. */
  runAudit?(deps: AuditDeps): Promise<AuditSummary>;
  /** A fresh UUID for the Claude session id of a dispatched worker; default `crypto.randomUUID`. */
  newUuid?(): string;
}

export function realContext(): CliContext {
  return {
    out: (l) => console.log(l),
    err: (l) => console.error(l),
    env: (n) => Deno.env.get(n),
    clock: () => new Date(),
    newId: () => `a-${crypto.randomUUID()}`,
    makeStore: (o) => new BeadsStore(o),
    makeRuntime: defaultRuntime,
    cwd: () => Deno.cwd(),
  };
}

class UsageError extends Error {}

const USAGE = [
  "usage:",
  "  baton next --as worker --session <name> [--beads-dir <dir>] [--state-dir <dir>]",
  "  baton done <action-id> --result <value> [--beads-dir <dir>] [--state-dir <dir>]",
  "  baton task start|unblock <task-id> --session <name> [--beads-dir <dir>] [--state-dir <dir>]",
  "  baton tick --beads-dir <dir> [--state-dir <dir>] [--claude-dir <dir>]",
  "  baton audit [--state-dir <dir>] [--claude-dir <dir>]",
  "  baton report [--state-dir <dir>] [--beads-dir <dir>] [--telemetry <file>] [--supplied <file>] [--l3-events <file>]",
  "  baton next --as orchestrator --session <name> ...   (RECEIVE for an unreferenced human turn)",
  "  baton done <action-id> --result new_request --criteria <text> --due <RFC3339>   (RECEIVE new_request; --file <json> is an alternative)",
  "  baton other-handled <turn> --session <name>   (resolve a pending `other` ASK marker)",
  "  baton dispatch <task> --to <session> [--create --model <m> --cwd <dir>] [--beads-dir <dir>] [--state-dir <dir>]   (the line a DISPATCH action prints)",
].join("\n");

export async function run(argv: string[], ctx: CliContext): Promise<number> {
  try {
    return await dispatch(argv, ctx);
  } catch (e) {
    if (e instanceof UsageError) {
      ctx.err(`baton: ${e.message}\n${USAGE}`);
      return 2;
    }
    ctx.err(`baton: ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  }
}

async function dispatch(argv: string[], ctx: CliContext): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        as: { type: "string" },
        session: { type: "string" },
        result: { type: "string" },
        "beads-dir": { type: "string" },
        "state-dir": { type: "string" },
        "claude-dir": { type: "string" },
        file: { type: "string" },
        criteria: { type: "string" },
        due: { type: "string" },
        telemetry: { type: "string" },
        supplied: { type: "string" },
        "l3-events": { type: "string" },
        to: { type: "string" },
        create: { type: "boolean" },
        model: { type: "string" },
        cwd: { type: "string" },
      },
    });
  } catch (e) {
    throw new UsageError((e as Error).message);
  }
  const { values, positionals } = parsed;
  const [cmd, ...rest] = positionals;
  // Session names are printed into command lines the agent runs: only shell-safe characters.
  if (values.session !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(values.session)) {
    throw new UsageError("--session may contain only letters, digits, '.', '_' and '-'");
  }
  const dirs = {
    stateDir: values["state-dir"] ?? defaultStateDir(ctx.env),
    beadsDir: values["beads-dir"] ?? ctx.env("BATON_BEADS_DIR"),
  };
  switch (cmd) {
    case "next": {
      if (values.as !== "worker" && values.as !== "orchestrator") {
        throw new UsageError("next: --as worker|orchestrator are the roles in this build");
      }
      if (!values.session) throw new UsageError("next: --session is required");
      return await cmdNext(ctx, dirs, values.as, values.session, values["claude-dir"]);
    }
    case "done": {
      if (rest.length !== 1) throw new UsageError("done: exactly one action id");
      if (values.result === undefined) throw new UsageError("done: --result is required");
      return await cmdDone(ctx, dirs, rest[0], values.result, values.file, {
        criteria: values.criteria,
        due: values.due,
      });
    }
    case "other-handled": {
      if (rest.length !== 1 || !values.session) {
        throw new UsageError("other-handled <turn> --session <name>");
      }
      return await cmdOtherHandled(ctx, dirs, rest[0], values.session);
    }
    case "report":
      return await cmdReport(ctx, dirs, {
        telemetry: values.telemetry,
        supplied: values.supplied,
        l3Events: values["l3-events"],
      });
    case "task": {
      const [op, id] = rest;
      if ((op !== "start" && op !== "unblock") || !id || rest.length !== 2) {
        throw new UsageError("task: start|unblock <task-id>");
      }
      if (!values.session) throw new UsageError("task: --session is required");
      return await cmdTask(ctx, dirs, op, id, values.session);
    }
    case "dispatch": {
      if (rest.length !== 1 || !values.to) {
        throw new UsageError("dispatch <task> --to <session> [--create --model <m> --cwd <dir>]");
      }
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(values.to)) {
        throw new UsageError("--to may contain only letters, digits, '.', '_' and '-'");
      }
      return await cmdDispatch(ctx, dirs, rest[0], values.to, {
        create: values.create,
        model: values.model,
        cwd: values.cwd,
      }, values["claude-dir"]);
    }
    case "tick":
      return await cmdTick(ctx, dirs, values["claude-dir"]);
    case "audit":
      return await cmdAudit(ctx, dirs, values["claude-dir"]);
    default:
      throw new UsageError(cmd ? `unknown command: ${cmd}` : "no command");
  }
}

// ---- tick | audit (thin wrappers; the logic is in src/tick and src/audit) --------

function claudeDir(ctx: CliContext, flag: string | undefined): string {
  const dir = flag ?? ctx.env("CLAUDE_CONFIG_DIR");
  if (dir) return dir;
  const home = ctx.env("HOME");
  if (!home) throw new Error("cannot locate the Claude config dir: pass --claude-dir");
  return `${home}/.claude`;
}

async function auditDeps(ctx: CliContext, dirs: Dirs, claude: string | undefined) {
  const log = logFor(ctx, dirs);
  const configDir = claudeDir(ctx, claude);
  const registry = new SessionRegistry(`${dirs.stateDir}/sessions.json`);
  return {
    clock: ctx.clock,
    store: new AuditStore(dirs.stateDir),
    sessions: (await registry.list()).map((r) => ({
      id: r.id,
      transcript: transcriptPathFor(r, configDir),
    })),
    events: () => log.events(),
    actions: () => log.actions(),
  };
}

async function cmdAudit(ctx: CliContext, dirs: Dirs, claude: string | undefined): Promise<number> {
  ctx.out(JSON.stringify(await (ctx.runAudit ?? runAudit)(await auditDeps(ctx, dirs, claude))));
  return 0;
}

async function cmdTick(ctx: CliContext, dirs: Dirs, claude: string | undefined): Promise<number> {
  const runtime = runtimeFor(ctx, dirs);
  const notifier: Notifier | undefined = ctx.makeNotifier?.() ?? runtime;
  if (!notifier) {
    throw new Error("tick: this build has no runtime adapter to notify through");
  }
  const log = logFor(ctx, dirs);
  const registry = new SessionRegistry(`${dirs.stateDir}/sessions.json`);
  const sessions = await registry.list();
  const configDir = claudeDir(ctx, claude);
  const paths = new Map(sessions.map((r) => [r.id, transcriptPathFor(r, configDir)]));
  const result = await runTick({
    clock: ctx.clock,
    newId: ctx.newId,
    sessions: registry,
    makeStore: (session) => storeFor(ctx, dirs, session),
    readStop: () => readLifecycleStop(dirs.stateDir),
    log,
    notifier,
    tickState: new FileTickState(`${dirs.stateDir}/tick-state.json`),
    activityAfter: (session, since) => {
      const p = paths.get(session);
      return p ? firstActivityAfter(p, since) : Promise.resolve(null);
    },
    audit: async () => (ctx.runAudit ?? runAudit)(await auditDeps(ctx, dirs, claude)),
  });
  // The orchestrator is pushed too, but only when its decision is a DISPATCH (never for WAIT).
  let orchestrators: unknown[] = [];
  if (dirs.beadsDir && runtime) {
    orchestrators = await notifyOrchestrators(affectedDeps(ctx, dirs, claude, runtime));
  }
  ctx.out(JSON.stringify(orchestrators.length ? { ...result, orchestrators } : result));
  return 0;
}

interface Dirs {
  stateDir: string;
  beadsDir: string | undefined;
}

function requireBeadsDir(dirs: Dirs): string {
  if (!dirs.beadsDir) {
    throw new Error(
      "no beads dir: pass --beads-dir or set BATON_BEADS_DIR (BEADS_DIR is never used)",
    );
  }
  return dirs.beadsDir;
}

function storeFor(ctx: CliContext, dirs: Dirs, session: string): TaskStore {
  return ctx.makeStore({ beadsDir: requireBeadsDir(dirs), session });
}

// ---- report -------------------------------------------------------------------

/**
 * `baton report`: R1-R16 as values and evidence: one JSON line, a blank line, then a short
 * table, all on stdout. The L3 request tasks are read only when a beads dir is given; telemetry
 * only with --telemetry; evaluator inputs only with --supplied (JSON). Anything not given is
 * `unknown`. Ticks observed are approximated by the stall events of L1.
 */
async function cmdReport(
  ctx: CliContext,
  dirs: Dirs,
  opts: { telemetry?: string; supplied?: string; l3Events?: string },
): Promise<number> {
  const read = ctx.readFile ?? ((p: string) => Deno.readTextFile(p));
  const log = logFor(ctx, dirs);
  const events = await log.events();
  const audit = await new AuditStore(dirs.stateDir).records();
  const requests = dirs.beadsDir
    ? await new RequestStore({
      beadsDir: dirs.beadsDir,
      session: "report",
      clock: ctx.clock,
    }).list()
    : undefined;
  const telemetry = opts.telemetry ? await readTelemetry(opts.telemetry) : undefined;
  const registry = await new SessionRegistry(`${dirs.stateDir}/sessions.json`).list();
  // Validated inside computeReport: unparseable or ill-typed input makes its rows unknown.
  let supplied: unknown = {};
  if (opts.supplied) {
    try {
      supplied = JSON.parse(await read(opts.supplied));
    } catch {
      supplied = null;
    }
    if (
      typeof supplied === "object" && supplied !== null && "l3UserEventsObserved" in supplied
    ) {
      throw new UsageError(
        "--supplied: l3UserEventsObserved is no longer accepted; pass the user-authored L3 " +
          "events themselves with --l3-events <file.json> (a JSON array of " +
          "{id, at, kind, task, request?})",
      );
    }
  }
  // The user-authored L3 events themselves; unreadable or unparseable = not observed (unknown rows).
  let l3Events: unknown;
  if (opts.l3Events) {
    try {
      l3Events = JSON.parse(await read(opts.l3Events));
    } catch {
      l3Events = null;
    }
  }
  // policy.json: absent or unreadable = the flag is unknown.
  let policy: Policy | undefined;
  try {
    const p = JSON.parse(await read(`${dirs.stateDir}/policy.json`));
    if (typeof p === "object" && p !== null && !Array.isArray(p)) policy = p as Policy;
  } catch { /* absent */ }
  const ticksObserved = events.filter((e) => e.type === "stall").length;
  const rows = computeReport({
    now: ctx.clock().toISOString(),
    events,
    audit,
    requests,
    telemetry,
    sessions: registry.map((r) => ({ id: r.id, telemetryId: r.env["CLAUDE_SESSION_ID"] ?? r.id })),
    ticksObserved,
    supplied,
    l3Events,
    policy,
  });
  ctx.out(JSON.stringify({ generated_at: ctx.clock().toISOString(), rows }));
  ctx.out("");
  ctx.out(renderTable(rows));
  return 0;
}

const logFor = (ctx: CliContext, dirs: Dirs) =>
  new ActionLog(`${dirs.stateDir}/actions.jsonl`, ctx.clock);

// ---- next ---------------------------------------------------------------

/**
 * R6 stall bookkeeping done by `next` as well as `tick` (spec §1): close the stall that an action
 * already resolved, and open one for the CAN action being handed out, so a stall that ends before
 * any tick ran is recorded. Best effort: it never fails `next`.
 */
async function nextStalls(
  ctx: CliContext,
  dirs: Dirs,
  claude: string | undefined,
  log: ActionLog,
  session: string,
  phase: "before" | "after",
  decision: { kind: string; open?: ActionRecord },
): Promise<void> {
  try {
    const sessions = await new SessionRegistry(`${dirs.stateDir}/sessions.json`).list();
    const rec = sessions.find((r) => r.id === session);
    const path = rec ? transcriptPathFor(rec, claudeDir(ctx, claude)) : undefined;
    const deps = {
      log,
      activityAfter: (_s: string, since: string) =>
        path ? firstActivityAfter(path, since) : Promise.resolve(null),
    };
    const actions = await log.actions();
    const c = {
      at: ctx.clock().toISOString(),
      events: await log.events(),
      mine: [...actions.values()].filter((a) => a.session === session),
    };
    if (phase === "before") {
      // Only closing: what is resolved by an action started since. Never clears or opens here.
      await closeStalls(deps, session, c, true, undefined);
    } else {
      await updateStall(deps, session, c, !CAN_NOT.has(decision.kind), decision.open);
    }
  } catch { /* bookkeeping must not break `next` */ }
}

async function cmdNext(
  ctx: CliContext,
  dirs: Dirs,
  role: "worker" | "orchestrator",
  session: string,
  claude: string | undefined,
): Promise<number> {
  const log = logFor(ctx, dirs);

  // A lifecycle stop (spec §3.2 step 0) comes before any action, so it also comes before
  // re-printing an open one; the open action stays open and `done` for it still works.
  const stop = await readLifecycleStop(dirs.stateDir);
  // Idempotent while an action is open: print the same action again.
  // The orchestrator's open RECEIVE survives a stop: the user's `return` must be receivable.
  let open = await log.openAction(session);
  if (stop && !(role === "orchestrator" && open?.kind === "RECEIVE")) open = null;
  // An open WORK is re-printed only while its premise holds: the task is still this session's
  // and in progress. If it was released, taken back, blocked or closed elsewhere, the action is
  // closed as `superseded` (recorded in L1) so it cannot wedge `next` forever. `tick` applies
  // the same check (src/tick/premise.ts).
  if (open && !(await openActionHolds(open, () => storeFor(ctx, dirs, session)))) {
    await log.done(open.id, "superseded");
    open = null;
  }
  // An open DISPATCH is re-printed only while its task is still in the dispatch queue; once the
  // handoff happened (or the task left the queue another way) it is superseded the same way. The
  // orchestrator does this AFTER the decision (below: it is re-printed only when the decision
  // selects the same DISPATCH, else superseded), so no task-store read comes before RECEIVE.
  if (open?.kind === "DISPATCH" && role !== "orchestrator" && dirs.beadsDir) {
    const t = await readDispatchTask(storeFor(ctx, dirs, session), open.task ?? "");
    if (!t || ineligibleReason(t) !== undefined) {
      await log.done(open.id, "superseded");
      open = null;
    }
  }
  // A still-eligible open DISPATCH is not re-printed on its own: the normal decision (RECEIVE >
  // stop > DISPATCH with the throttle and EPIC checks > WAIT) runs first, so a human turn, a stop
  // or a usage threshold crossed since it was issued is never blocked behind it. The open one is
  // re-printed only when that decision selects the very same DISPATCH again.
  let reopen: typeof open = null;
  if (open?.kind === "DISPATCH" && role === "orchestrator") {
    reopen = open;
    open = null;
  }
  await nextStalls(ctx, dirs, claude, log, session, "before", { kind: "" });
  if (open && !isTurnEndKind(open.kind)) {
    await nextStalls(ctx, dirs, claude, log, session, "after", { kind: open.kind, open });
    print(ctx, dirs, open, true);
    if (role === "orchestrator") await printPendingOther(ctx, dirs, log);
    return 0;
  }

  // With a stop active the action does not depend on task state: no store access, so the
  // shutdown instruction survives a task-store outage.
  let action: Action;
  let input: unknown;
  let refs: string[] | undefined;
  let usageNote: string | undefined;
  if (role === "orchestrator") {
    const d = await orchestratorDecisionFor(ctx, dirs, session, claude, stop, true);
    action = d.action;
    input = d.input;
    refs = d.refs;
    // The usage reading is reported on every orchestrator `next`; `unknown` is never silent.
    if (d.view) {
      usageNote = describeUsage(d.view.usage);
      // A held-back EPIC says when its count can change (the window slides on the clock).
      if (action.kind === "WAIT" && action.source === WAIT_EPIC_LIMIT) {
        const reset = Object.values(d.view.epicResetAt ?? {}).sort()[0];
        usageNote += `\nepic dispatch limit: ${d.view.policy.epicLimit} per ` +
          `${d.view.policy.epicWindowMs / 3_600_000} h` +
          (reset ? `; the oldest counted dispatch leaves the window at ${reset}` : "");
      }
    }
  } else {
    const view: WorkerView = {
      session,
      tasks: stop ? [] : await storeFor(ctx, dirs, session).listSessionTasks(),
      lifecycleStop: stop,
    };
    action = decide("worker", view);
    input = {
      session,
      lifecycle_stop: view.lifecycleStop ?? null,
      tasks: view.tasks.map((t) => ({
        id: t.id,
        status: t.state.status,
        assignee: t.state.assignee,
        open_blockers: t.openBlockers,
      })),
    };
  }
  if (reopen) {
    if (
      action.kind === "DISPATCH" && action.target === reopen.task && action.to === reopen.detail &&
      action.commands.join("\n") === reopen.commands.join("\n")
    ) {
      await nextStalls(ctx, dirs, claude, log, session, "after", {
        kind: reopen.kind,
        open: reopen,
      });
      print(ctx, dirs, reopen, true, usageNote);
      await printPendingOther(ctx, dirs, log);
      return 0;
    }
    await log.done(reopen.id, "superseded");
  }
  const id = ctx.newId();
  const rec = await log.issue({
    id,
    role,
    session,
    task: "task" in action ? action.task : action.kind === "DISPATCH" ? action.target : undefined,
    kind: action.kind,
    detail: detailOf(action),
    commands: action.commands,
    accepts: action.accepts,
    input,
    refs,
  });
  // A turn-ending action needs no `done`: it is closed at once so it never blocks the next call.
  if (isTurnEnd(action)) await log.done(id, "none");
  await nextStalls(ctx, dirs, claude, log, session, "after", {
    kind: action.kind,
    open: isTurnEnd(action) ? undefined : (await log.actions()).get(id),
  });
  const { type: _t, ...record } = rec;
  print(ctx, dirs, record, false, usageNote);
  if (role === "orchestrator") await printPendingOther(ctx, dirs, log);
  return 0;
}

/**
 * What `next --as orchestrator` decides: RECEIVE, then the lifecycle stop, then DISPATCH, else
 * WAIT. `refresh` re-runs the audit first (a `next`); the notify path decides on the cached
 * evidence. The same function serves both, so the input snapshot of a notify equals the one `next`
 * records (R14).
 */
async function orchestratorDecisionFor(
  ctx: CliContext,
  dirs: Dirs,
  session: string,
  claude: string | undefined,
  stop: StopReason | undefined,
  refresh: boolean,
): Promise<{ action: Action; input: unknown; refs?: string[]; view?: DispatchView }> {
  const log = logFor(ctx, dirs);
  const events = await log.events();
  const referenced = new Set<string>();
  for (const e of events) {
    if (e.type === "issued") {
      // A RECEIVE's refs list every turn it accounts for (R15 evidence), but only its target is
      // taken off the queue: each other turn still needs its own RECEIVE and token.
      if (e.kind === "RECEIVE") { if (e.detail) referenced.add(e.detail); }
      else for (const r of e.refs ?? []) referenced.add(r);
    }
    if (e.type === "receive_class") referenced.add(e.turn);
  }
  // Turns are read even with a stop active: RECEIVE comes before the stop (spec §3.3).
  // The cached audit may predate the newest human turn: refresh it first. A failed refresh is
  // not fatal: warn, record, and decide on the cached evidence.
  if (refresh) {
    try {
      await (ctx.runAudit ?? runAudit)(await auditDeps(ctx, dirs, claude));
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      ctx.err(`WARNING: audit refresh failed (${msg}); using the cached audit evidence`);
      try {
        await log.exec({
          id: null,
          session,
          command: "audit_refresh",
          ok: false,
          detail: msg,
        });
      } catch { /* recording must not break `next` */ }
    }
  }
  const turns = (await new AuditStore(dirs.stateDir).records()).flatMap((r) =>
    r.type === "human_turn" ? [{ id: r.key, session: r.session, at: r.at }] : []
  );
  // RECEIVE and the lifecycle stop need only the audit and L1: decide them first, so a task-store
  // outage cannot keep them from being issued. The dispatch queue is read lazily, only when
  // neither applies (and with a beads dir).
  const receiveView = { session, turns, referenced };
  let action = decideOrchestrator({ receive: receiveView, lifecycleStop: stop });
  let view: DispatchView | undefined;
  if (action.kind === "WAIT" && dirs.beadsDir) {
    try {
      view = await loadDispatchView({
        session,
        stateDir: dirs.stateDir,
        clock: ctx.clock,
        log,
        sessions: new SessionRegistry(`${dirs.stateDir}/sessions.json`),
        makeStore: (s) => storeFor(ctx, dirs, s),
        runtime: runtimeFor(ctx, dirs),
        cwd: ctx.cwd?.(),
        read: ctx.readFile,
      });
      action = decideOrchestrator({
        receive: receiveView,
        lifecycleStop: stop,
        dispatch: view,
      });
    } catch (e) {
      const m = e instanceof Error ? e.message : String(e);
      ctx.err(
        `WARNING: the dispatch queue could not be read (${m}); waiting (dispatch_unavailable)`,
      );
      try {
        await log.exec({
          id: null,
          session,
          command: "dispatch_view",
          ok: false,
          detail: m,
        });
      } catch { /* recording must not break `next` */ }
      action = { kind: "WAIT", source: WAIT_DISPATCH_UNAVAILABLE, commands: [], accepts: ["none"] };
    }
  }
  const target = action.kind === "RECEIVE" ? action.target : undefined;
  const turn = turns.find((t) => t.id === target);
  let refs: string[] | undefined;
  if (turn) {
    // The first RECEIVE issued after the arrivals accounts for every pending human turn of the
    // session (R15 checks each turn against the first action after it), target first.
    refs = [
      turn.id,
      ...turns.filter((t) => t.session === session && t.id !== turn.id && !referenced.has(t.id))
        .map((t) => t.id),
    ];
  }
  const input: Record<string, unknown> = {
    session,
    lifecycle_stop: stop ?? null,
    turn: turn?.id ?? null,
    turn_at: turn?.at ?? null,
    human_turns: turns.filter((t) => t.session === session).length,
  };
  if (view) input.dispatch = dispatchInput(view);
  return { action, input, refs, view };
}

function runtimeFor(ctx: CliContext, dirs: Dirs): RuntimeAdapter | undefined {
  return ctx.makeRuntime?.({ stateDir: dirs.stateDir });
}

/** Everything the notify-after-write and the tick's orchestrator pass need, from the context. */
function affectedDeps(
  ctx: CliContext,
  dirs: Dirs,
  claude: string | undefined,
  runtime: RuntimeAdapter | undefined,
): AffectedDeps {
  return {
    runtime,
    log: logFor(ctx, dirs),
    newId: ctx.newId,
    clock: ctx.clock,
    sessions: new SessionRegistry(`${dirs.stateDir}/sessions.json`),
    makeStore: (s) => storeFor(ctx, dirs, s),
    readStop: () => readLifecycleStop(dirs.stateDir),
    activityAfter: async (s, since) => {
      const rec = (await new SessionRegistry(`${dirs.stateDir}/sessions.json`).list())
        .find((r) => r.id === s);
      return rec
        ? await firstActivityAfter(transcriptPathFor(rec, claudeDir(ctx, claude)), since)
        : null;
    },
    orchestratorDecision: async (s) => {
      const d = await orchestratorDecisionFor(
        ctx,
        dirs,
        s,
        claude,
        await readLifecycleStop(dirs.stateDir),
        false,
      );
      return { action: d.action, input: d.input };
    },
  };
}

/** After a write that changes another session's input: notify the owners (best-effort). */
async function notifyAfterWrite(
  ctx: CliContext,
  dirs: Dirs,
  task: string,
  actor: string,
): Promise<void> {
  if (!dirs.beadsDir) return;
  const runtime = runtimeFor(ctx, dirs);
  if (!runtime) return;
  try {
    await notifyAffected(affectedDeps(ctx, dirs, undefined, runtime), task, actor);
  } catch { /* the write already happened; a notify never fails it */ }
}

/** `other` turns still without a later reference or an explicit handled record (never dropped). */
async function printPendingOther(ctx: CliContext, dirs: Dirs, log: ActionLog): Promise<void> {
  for (const p of pendingOther(await log.events())) {
    ctx.out(
      `PENDING ASK turn ${p.turn} (classified other at ${p.at}): needs a human answer; ` +
        `no gate exists in this build. It stays listed until a later reference ` +
        `(answer/comment) or \`${
          withDirs(`baton other-handled ${p.turn} --session ${p.session}`, dirs)
        }\`.`,
    );
  }
}

async function cmdOtherHandled(
  ctx: CliContext,
  dirs: Dirs,
  turn: string,
  session: string,
): Promise<number> {
  const log = logFor(ctx, dirs);
  if (!pendingOther(await log.events()).some((p) => p.turn === turn)) {
    ctx.err(`baton: turn ${turn} has no pending \`other\` marker`);
    return 1;
  }
  await log.exec({ id: null, session, command: `${OTHER_HANDLED} ${turn}`, ok: true });
  ctx.out(`recorded: ${turn} handled`);
  return 0;
}

const isTurnEndKind = (k: string) => k === "WAIT" || k === "STOP";

function detailOf(a: Action): string | undefined {
  if (a.kind === "WAIT") return a.source;
  if (a.kind === "STOP") return a.reason;
  if (a.kind === "RECEIVE") return a.target;
  if (a.kind === "DISPATCH") return a.to;
  return undefined;
}

const shq = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;

/** Printed `baton ...` lines carry the resolved directories, so they run as shown. */
function withDirs(cmd: string, dirs: Dirs): string {
  if (!cmd.startsWith("baton ")) return cmd;
  const flags = [`--state-dir ${shq(dirs.stateDir)}`];
  if (dirs.beadsDir) flags.push(`--beads-dir ${shq(dirs.beadsDir)}`);
  return `${cmd} ${flags.join(" ")}`;
}

/** The RECEIVE new_request report line with the resolved dirs (a `baton done` call: self-matched). */
export function receiveNewRequestTemplate(
  actionId: string,
  dirs: Dirs,
  criteria = "CRITERIA_TEXT",
  due = "DUE_RFC3339",
): string {
  return withDirs(newRequestCommand(actionId, criteria, due), dirs);
}

function print(
  ctx: CliContext,
  dirs: Dirs,
  rec: ActionRecord,
  reprint: boolean,
  note?: string,
): void {
  const a = { ...rec, commands: rec.commands.map((c) => withDirs(c, dirs)) };
  const head = a.task ? `${a.kind} ${a.task}` : a.detail ? `${a.kind} ${a.detail}` : a.kind;
  ctx.out(`ACTION ${head}${reprint ? "  (still open: same action as before)" : ""}`);
  if (note) ctx.out(note);
  switch (a.kind) {
    case "RUN":
    case "DISPATCH":
      ctx.out("Run exactly these lines, then report:");
      for (const c of a.commands) ctx.out(`  ${c}`);
      break;
    case "WORK":
      ctx.out(
        `Do the work of task ${a.task}. When finished, report one of: ${a.accepts.join(" | ")}`,
      );
      ctx.out(`  (blocked:<task> names the task you are waiting for)`);
      break;
    case "RECEIVE": {
      const at = (rec.input as { turn_at?: string } | null)?.turn_at;
      ctx.out(
        `Classify the human turn ${a.detail}${at ? ` (typed at ${at})` : ""} into one result: ` +
          a.accepts.join(" | "),
      );
      ctx.out(
        "  new_request: report it with exactly one command, no file needed. Replace CRITERIA_TEXT",
      );
      ctx.out(
        "  with the acceptance criteria (inside the single quotes write each ' as '\\'' ) and " +
          "DUE_RFC3339 with the due date-time with a zone (e.g. 2026-12-05T18:00:00+09:00):",
      );
      ctx.out(`  ${receiveNewRequestTemplate(a.id, dirs)}`);
      ctx.out("  other: listed as a pending ASK in every next until resolved.");
      break;
    }
    case "WAIT":
      ctx.out(
        DISPATCH_WAIT_REASONS.includes(a.detail ?? "")
          ? `End your turn. Dispatch is held back: ${a.detail}. You will be woken when that changes.`
          : `End your turn. You will be woken by: ${a.detail}`,
      );
      break;
    case "STOP":
      ctx.out(`End your turn. Stop reason: ${a.detail}`);
      break;
    default:
      ctx.out("(action kind not implemented in this build)");
  }
  const needsDone = !isTurnEndKind(a.kind);
  const doneCmd = a.kind === "RECEIVE"
    ? receiveNewRequestTemplate(a.id, dirs)
    : withDirs(`baton done ${a.id} --result <value>`, dirs);
  if (needsDone) ctx.out(`Report with: ${doneCmd}   (result: ${a.accepts.join("|")})`);
  ctx.out(JSON.stringify({
    id: a.id,
    kind: a.kind,
    session: a.session,
    task: a.task ?? null,
    detail: a.detail ?? null,
    commands: a.commands,
    accepts: a.accepts,
    done: needsDone ? doneCmd : null,
  }));
}

// ---- done ---------------------------------------------------------------

async function cmdDone(
  ctx: CliContext,
  dirs: Dirs,
  id: string,
  result: string,
  file: string | undefined,
  inline: { criteria?: string; due?: string } = {},
): Promise<number> {
  const log = logFor(ctx, dirs);
  const a = (await log.actions()).get(id);
  if (!a) {
    ctx.err(`baton: unknown action id ${id}`);
    return 1;
  }
  if (a.done_at) {
    if (a.result === result) {
      ctx.out(`already recorded: ${id} = ${result}`);
      return 0;
    }
    ctx.err(`baton: action ${id} was already reported as "${a.result}"`);
    return 1;
  }
  if (!acceptsResult(a, result)) {
    ctx.err(
      `baton: result "${result}" is not accepted for ${a.kind}; accepted: ${a.accepts.join(" | ")}`,
    );
    return 1;
  }

  if (
    (file !== undefined || inline.criteria !== undefined || inline.due !== undefined) &&
    a.kind !== "RECEIVE"
  ) {
    ctx.err("baton: --file/--criteria/--due are only for RECEIVE new_request");
    return 2;
  }
  if (a.kind === "RECEIVE") {
    const out = await handleReceiveDone(
      {
        log,
        stateDir: dirs.stateDir,
        requestStore: (session) =>
          new RequestStore({
            beadsDir: requireBeadsDir(dirs),
            session,
            clock: ctx.clock,
          }),
        readFile: ctx.readFile ?? ((p) => Deno.readTextFile(p)),
      },
      a,
      result,
      file,
      inline,
    );
    if (!out.ok) {
      ctx.err(`baton: refused: ${out.error}; the action stays open`);
      return 1;
    }
    for (const m of out.messages) ctx.out(m);
    for (const w of out.warn ?? []) ctx.err(`baton: ${w}`);
  }
  let notifyTask: string | undefined;
  if (a.kind === "WORK") {
    if (result === "question") {
      ctx.err(
        "baton: result `question` is not implemented yet (the gate flow arrives with child 6); " +
          "the action stays open. Report done or blocked:<task>.",
      );
      return 2;
    }
    const store = storeFor(ctx, dirs, a.session);
    const task = a.task!;
    const blocker = result.slice(RESULT_BLOCKED_PREFIX.length);
    // Recovery: a crash after the store write but before `done` was logged leaves the task
    // already in the reported state. A retry must then only log, not re-apply (which would
    // fail "already closed" forever).
    const cur = await store.getTask(task);
    const already = !!cur &&
      (result === "done"
        ? cur.state.status === "Closed"
        // Blocked with a dependency on exactly that task; it may have closed before the retry.
        : cur.state.status === "Blocked" &&
          (cur.allBlockers ?? cur.openBlockers).includes(blocker));
    if (!already) {
      const out = result === "done"
        ? await store.apply(task, {
          name: "close",
          params: { actor: "AgentA", holder_gone: false, recheck: false },
        })
        : await store.apply(task, { name: "block", params: { actor: "AgentA" } }, { blocker });
      if (!out.ok) {
        ctx.err(`baton: refused: ${out.reason}; the action stays open`);
        return 1;
      }
    }
    await log.exec({
      id,
      session: a.session,
      command: result === "done" ? `close ${task}` : `block ${task} by ${blocker}`,
      ok: true,
      detail: already ? "recovered: the store already reflected the result" : undefined,
    });
    // A close or block changes what the orchestrator (and an EPIC owner) sees. A recovery
    // re-log applied nothing, so it notifies nothing.
    if (!already) notifyTask = task;
  }
  // RUN: the command already applied itself (`baton task ...`); WAIT/STOP: nothing to apply.
  await log.done(id, result);
  ctx.out(`recorded: ${id} = ${result}`);
  if (notifyTask) await notifyAfterWrite(ctx, dirs, notifyTask, a.session);
  return 0;
}

// ---- task start | unblock -------------------------------------------------

async function cmdTask(
  ctx: CliContext,
  dirs: Dirs,
  op: "start" | "unblock",
  taskId: string,
  session: string,
): Promise<number> {
  const log = logFor(ctx, dirs);
  const store = storeFor(ctx, dirs, session);
  const command = `baton task ${op} ${taskId} --session ${session}`;
  const open = await log.openAction(session);
  const underAction = open && open.kind === "RUN" && open.commands.includes(command) ? open : null;

  const out = await store.apply(
    taskId,
    op === "start"
      ? { name: "start", params: { actor: "AgentA" } }
      : { name: "unblock", params: { actor: "AgentA" } },
  );
  await log.exec({
    id: underAction?.id ?? null,
    session,
    command,
    ok: out.ok,
    detail: out.ok ? undefined : out.reason,
  });
  if (underAction && !underAction.started_at) await log.started(underAction.id);
  if (!out.ok) {
    ctx.err(`baton: refused: ${out.reason}`);
    return 1;
  }
  ctx.out(`ok: ${taskId} is now ${out.view.state.status}`);
  // An unblock changes what the orchestrator and an EPIC owner see; `start` does not.
  if (op === "unblock") await notifyAfterWrite(ctx, dirs, taskId, session);
  return 0;
}

// ---- dispatch -----------------------------------------------------------------

async function cmdDispatch(
  ctx: CliContext,
  dirs: Dirs,
  task: string,
  to: string,
  flags: { create?: boolean; model?: string; cwd?: string },
  claude: string | undefined,
): Promise<number> {
  const beadsDir = requireBeadsDir(dirs);
  const log = logFor(ctx, dirs);
  const registry = new SessionRegistry(`${dirs.stateDir}/sessions.json`);
  // The open DISPATCH action this call executes, if any: it is marked started like a RUN.
  let under: { id: string; started: boolean } | undefined;
  for (const a of (await log.actions()).values()) {
    if (a.kind === "DISPATCH" && !a.done_at && a.task === task && a.detail === to) {
      under = { id: a.id, started: !!a.started_at };
    }
  }
  const write = ctx.writeFile ?? (async (p: string, t: string) => {
    await Deno.mkdir(p.slice(0, p.lastIndexOf("/")), { recursive: true });
    await Deno.writeTextFile(p, t);
  });
  const res = await runDispatch(
    {
      ...affectedDeps(ctx, dirs, claude, runtimeFor(ctx, dirs)),
      stateDir: dirs.stateDir,
      beadsDir,
      registry,
      runtime: runtimeFor(ctx, dirs),
      writeFile: write,
      read: ctx.readFile,
      newUuid: ctx.newUuid ?? (() => crypto.randomUUID()),
      underAction: under,
    },
    {
      task,
      to,
      create: flags.create,
      model: flags.model,
      cwd: flags.cwd,
      bootstrap: withDirs(`baton next --as worker --session ${to}`, dirs),
    },
  );
  if (under && !under.started) await log.started(under.id);
  for (const l of res.out) ctx.out(l);
  for (const l of res.err) ctx.err(l);
  return res.code;
}

if (import.meta.main) {
  Deno.exit(await run(Deno.args, realContext()));
}
