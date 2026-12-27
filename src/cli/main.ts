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
import {
  decide,
  decideOrchestrator,
  RETIRE_STUCK_FAILURES,
  retireTarget,
  stuckRetires,
  type TaskView,
  type WorkerView,
} from "../core/decide.ts";
import { handleReceiveDone } from "../request/done.ts";
import { newRequestCommand } from "../request/receive.ts";
import { REQUEST_DECIDED, REQUEST_PLANNED, REQUEST_STEP, RequestStore } from "../request/store.ts";
import { mayDecide } from "../request/acceptance.ts";
import { isRfc3339 } from "../request/fields.ts";
import {
  OTHER_HANDLED,
  pendingOther,
  RULE_SETTLED_SHOWN,
  unshownRuleSettled,
} from "../request/other.ts";
import { acquireDirLock, type LockOptions } from "../log/lock.ts";
import {
  isJournalId,
  isRequestId,
  L3_DISPOSED,
  l3Dispositions,
  NO_REQUEST,
} from "../report/l3_disposition.ts";
import {
  type AskFacts,
  findAsk,
  type FlowOutcome,
  type GateLock,
  type GatePort,
  gatesEverOpened,
  handleAskDone,
  handleRuleReviewDone,
  PRECEDENT_HIT,
  syncGateClosures,
} from "../request/gate_flow.ts";
import { handleJudgeDone } from "../request/judge.ts";
import { closeRoutedJudges, routeScenes, type SceneStep } from "../request/scene_flow.ts";
import { foldScenes, isSceneRef, sceneIdOf } from "../request/scene.ts";
import { GateStore } from "../gate/store.ts";
import { RuleStore } from "../rules/store.ts";
import { pendingReview } from "../core/review.ts";
import {
  NoUserRowsError,
  readPolicyHandledCommands,
  readPolicyUserActors,
  readUserL3Events,
  userEventRefsFor,
} from "../report/l3_journal.ts";
import { collectUsage, writeUsage } from "../dispatch/usage_collect.ts";
import { dispatchDelaysFrom } from "../report/metrics.ts";
import { computeReport, type Policy, renderTable } from "../report/report.ts";
import { readTelemetry } from "../telemetry/otel.ts";
import { ActionLog, type ActionRecord, type Clock, type LogEvent } from "../log/actions.ts";
import { adoptEarlierOrchestrators, earlierOrchestrators } from "../day/adoption.ts";
import { adoptedSessions, isAdoptedAway } from "../log/adopt.ts";
import { readLifecycleRecord, readLifecycleStop } from "../log/lifecycle.ts";
import { type DayDeps, runStep, type StepCaller, type TimedListing } from "../day/steps.ts";
import { beginStart, ensureOrchestrator, s8Hint } from "../day/start.ts";
import { checkThreshold } from "../day/rollover.ts";
import { readTimed } from "../day/timed.ts";
import {
  dayInput,
  type DayState,
  type DayStepName,
  type DayView,
  dayView,
  readDay,
  START_STEPS,
  type StartStepName,
  type ViewHint,
} from "../day/state.ts";
import { readSwitch, type RunHook, runHookCommand } from "../day/trigger.ts";
import { readUsage } from "../dispatch/usage.ts";
import { defaultStateDir, SessionRegistry } from "../log/sessions.ts";
import { type BdRunner, BeadsStore } from "../store/beads.ts";
import type { TaskStore } from "../store/port.ts";
import {
  type AuditDeps,
  AuditStore,
  type AuditSummary,
  firstActivityAfter,
  runAudit,
} from "../audit/audit.ts";
import { transcriptPathFor } from "../audit/transcript.ts";
import { type JevPort, loadJevConfig, unavailableJevPort } from "../classify/jev.ts";
import { FileTickState } from "../tick/state.ts";
import { openActionHolds } from "../tick/premise.ts";
import { CAN_NOT, closeStalls, updateStall } from "../tick/stall.ts";
import { type Notifier, ownPaneOf, readSessionState, runTick, snapshot } from "../tick/tick.ts";
import { installedWrapper } from "./installed.ts";
import type { RuntimeAdapter } from "../runtime/port.ts";
import { type AffectedDeps, notifyAffected, notifyOrchestrators } from "../dispatch/notify.ts";
import { runDispatch } from "../dispatch/run.ts";
import { describeUsage } from "../dispatch/usage.ts";
import {
  dispatchInput,
  gateInput,
  loadDispatchView,
  readDispatchTask,
  readPolicy,
  sceneInput,
} from "../dispatch/view.ts";
import {
  DISPATCH_WAIT_REASONS,
  type DispatchView,
  WAIT_DISPATCH_UNAVAILABLE,
  WAIT_EPIC_LIMIT,
} from "../dispatch/types.ts";
import { epicHolds, epicOf, ineligibleReason, ownerMayTake, validId } from "../dispatch/decide.ts";
import { isRedecidedKind, stillDecided } from "../tick/premise.ts";
import { defaultRuntime } from "./runtime_default.ts";
import { readWorkerContext } from "../day/worker_context.ts";
import { attachEpicFacts, type PrPort } from "../epic/facts.ts";
import { ghPrPort } from "../epic/pr.ts";
import { recordedPlan } from "../epic/facts.ts";
import { handlePlanDone, PLAN_SCHEMA } from "../epic/plan.ts";
import { runEpicClose } from "../epic/close.ts";
import { runWorkerRollover } from "../session/worker_rollover.ts";
import { type RetroHook, runRetire, runRetroHook } from "../session/retire.ts";

export interface CliContext {
  out(line: string): void;
  err(line: string): void;
  /** Environment lookup; only BATON_HOME, BATON_BEADS_DIR, HOME, CLAUDE_CONFIG_DIR, CLAUDE_SESSION_ID, CLAUDE_CODE_SESSION_ID and HERDR_PANE_ID are ever asked for. */
  env(name: string): string | undefined;
  clock: Clock;
  newId(): string;
  makeStore(opts: { beadsDir: string; session: string }): TaskStore;
  /** The gate store (ASK, the user's answer, RULE_REVIEW); default `GateStore`, injected by tests. */
  makeGateStore?(opts: { beadsDir: string; session: string; userName?: string }): GatePort;
  /** Options of the gate lock (`<state dir>/locks/gate.lock`): poll count and sleep, for tests. */
  gateLock?: Partial<Omit<LockOptions, "dir" | "what">>;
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
  /** The Jev port `tick` labels unknown screens with; defaults to one that is always unavailable. */
  makeJevPort?(): JevPort;
  /** Reads a file the agent wrote (`--file`, `--supplied`); defaults to the filesystem. */
  readFile?(path: string): Promise<string>;
  /** `--audit-from`: a session never audited before starts reading at its first line at/after this time. */
  auditFrom?: string;
  /** The audit runner (tick, audit and the orchestrator's `next` refresh); defaults to `runAudit`. */
  runAudit?(deps: AuditDeps): Promise<AuditSummary>;
  /** A fresh UUID for the Claude session id of a dispatched worker; default `crypto.randomUUID`. */
  newUuid?(): string;
  /** Runs an E7 / S9 hook command (an argument vector, no shell); default `Deno.Command`. */
  runHook?: RunHook;
  /** Runs the retrospective hook of `session retire` (path + session id); default `Deno.Command`. */
  runRetroHook?: RetroHook;
  /**
   * The state of a GitHub PR (CLOSE_EPIC's precondition); default `gh pr view`. Absent = every PR
   * state is unknown, so no EPIC is closed.
   */
  makePrPort?(): PrPort;
  /** Overall deadline of one epic's PR reads in ms (default 20 s; a test shortens it). */
  prDeadlineMs?: number;
  /**
   * S4: the wake-due and overdue listing of the task store (read-only). Default: `bd` through
   * `src/day/timed.ts` on the beads dir; tests inject a fake.
   */
  makeTimedReader?(opts: { beadsDir: string }): (now: Date) => Promise<TimedListing>;
  /** Runs `bd` for the report's journal read (`--user-actor`); default `Deno.Command`. */
  bdRunner?: BdRunner;
  /**
   * The absolute path of the installed `<root>/bin/baton` when this is an installed release;
   * printed lines then name it, so they run also where `baton` is not on PATH.
   */
  batonPath?: string;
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
    runHook: runHookCommand,
    runRetroHook,
    makePrPort: () => ghPrPort(),
    batonPath: installedWrapper(Deno.execPath()),
  };
}

class UsageError extends Error {}

const USAGE = [
  "usage:",
  "  baton next --as worker --session <name> [--beads-dir <dir>] [--state-dir <dir>] [--user-actor <name> ...]",
  "  baton done <action-id> --result <value> [--beads-dir <dir>] [--state-dir <dir>]",
  "  baton task start|unblock <task-id> --session <name> [--beads-dir <dir>] [--state-dir <dir>]",
  "  baton tick --beads-dir <dir> [--state-dir <dir>] [--claude-dir <dir>]",
  "  baton audit [--state-dir <dir>] [--claude-dir <dir>] [--audit-from <RFC3339>]",
  "  baton report [--state-dir <dir>] [--beads-dir <dir>] [--telemetry <file>] [--supplied <file>] [--l3-events <file> | --user-actor <name> ...] [--since <RFC3339>] [--manual-session <id> ...] [--gate-wait <gate-id>,<start>[,<end>] ...] [--container-epic <id> ...] [--beads-events <file>] [--unrecorded-support <epic>=<n> ...]   (R11(3): leave out an EPIC that is only a bin for tasks, unless a worker ever held it; the beads events export; support the records miss, declared by the evaluator only)",
  "  baton next --as orchestrator --session <name> ...   (RECEIVE for an unreferenced human turn)",
  "  baton done <action-id> --result new_request --criteria <text> --due <RFC3339>   (RECEIVE new_request; --file <json> is an alternative)",
  "  baton done <action-id> --result answer:<gate> --answer <token>   (RECEIVE: the user's answer to a gate)",
  '  baton done <action-id> --result done --recheck "<what to watch>"   (WORK on a user-feedback task: closes it and records the recheck text)',
  "  baton done <action-id> --result filled --file <json>   (ASK: the gate template parts)",
  "  baton done <action-id> --result rule|no_rule [--file <json>]   (RULE_REVIEW)",
  "  baton other-handled <turn> --session <name>   (mark a pending `other` turn handled by hand)",
  "  baton event-disposed <journal-id> <request|none> --session <name>   (record what became of a user's L3 event: R15 stops waiting; a request attributes it for R3)",
  "  baton usage collect --file <reading> [--state-dir <dir>]   (write usage.json from the --json output of the skill's usage_gate.ts, e.g. --file /dev/stdin; an unusable reading writes nothing and exits 1)",
  "  baton request plan <request-id> <task-id>... --session <name> --beads-dir <dir>   (link the tasks that carry a received request out; received -> planned)",
  "  baton request accept|reject <request-id> --by <actor> [--test] --session <name> --beads-dir <dir>   (awaiting_acceptance -> accepted|rejected; only a user actor, or the orchestrator with --test on a test request)",
  "  baton request withdraw <request-id> --by <actor> [--test] --session <name> --beads-dir <dir>   (accepted -> rejected: the user rejects an accepted request; same authority as accept)",
  "  baton day e1|e2|e3|e4|e5|e6|e7|e8 [--record <id>] [--session <name>] [--beads-dir <dir>] [--state-dir <dir>]   (the day end / away / pause steps; the line a RUN day-step action prints)",
  "  baton day s1|s2|s3|s4|s5|s6|s7|s8|s9|s10 [--record <id>] [--worker <id>] [--item <id>] [--session <name>] [--beads-dir <dir>] [--state-dir <dir>] [--claude-dir <dir>]   (the day start / return steps; --worker for S6, --item for S8)",
  "  baton day rollover [--record <id>]   (the allowed mid-day orchestrator rollover: the line a ROLLOVER action prints)",
  "  baton day status [--state-dir <dir>]   (the day machine: phase, mode, record)",
  "  baton dispatch <task> --to <session> [--create --model <m> --cwd <dir>] [--beads-dir <dir>] [--state-dir <dir>]   (the line a DISPATCH action prints)",
  "  baton worker rollover --session <name> --reason <1|2> [--beads-dir <dir>] [--state-dir <dir>]   (the line a worker's ROLLOVER action prints)",
  "  baton session retire <id> [--beads-dir <dir>] [--state-dir <dir>]   (a RETIRE action's line; by hand for an ended orchestrator)",
  "  baton epic close <epic> --session <name> [--beads-dir <dir>] [--state-dir <dir>]   (the line a CLOSE_EPIC action prints)",
  "  baton done <action-id> --result filled --file <json>   (PLAN: the child-task list)",
].join("\n");

/**
 * Claude Code puts the id of the running session in `CLAUDE_CODE_SESSION_ID`; baton's own spawned
 * workers carry `CLAUDE_SESSION_ID` in the env it gives them. A session that registers itself (an
 * orchestrator's `next`) must record that id, or the audit looks for its transcript under the
 * session's name and finds nothing. `CLAUDE_SESSION_ID`, when set, wins.
 */
export function withClaudeSessionId(ctx: CliContext): CliContext {
  return {
    ...ctx,
    env: (name) =>
      name === "CLAUDE_SESSION_ID"
        ? (ctx.env(name) || ctx.env("CLAUDE_CODE_SESSION_ID") || undefined)
        : ctx.env(name),
  };
}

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

async function dispatch(argv: string[], baseCtx: CliContext): Promise<number> {
  let ctx = baseCtx;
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
        answer: { type: "string" },
        recheck: { type: "string" },
        criteria: { type: "string" },
        due: { type: "string" },
        telemetry: { type: "string" },
        supplied: { type: "string" },
        "l3-events": { type: "string" },
        "beads-events": { type: "string" },
        "unrecorded-support": { type: "string", multiple: true },
        since: { type: "string" },
        "audit-from": { type: "string" },
        "manual-session": { type: "string", multiple: true },
        "gate-wait": { type: "string", multiple: true },
        "container-epic": { type: "string", multiple: true },
        "user-actor": { type: "string", multiple: true },
        to: { type: "string" },
        create: { type: "boolean" },
        model: { type: "string" },
        cwd: { type: "string" },
        record: { type: "string" },
        worker: { type: "string" },
        item: { type: "string" },
        reason: { type: "string" },
        by: { type: "string" },
        test: { type: "boolean" },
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
  if (values["audit-from"] !== undefined) {
    const t = values["audit-from"];
    if (!/^\d{4}-\d\d-\d\dT[\d:.]+(Z|[+-]\d\d:\d\d)$/.test(t) || Number.isNaN(Date.parse(t))) {
      throw new UsageError("--audit-from needs an RFC 3339 date-time with an explicit zone");
    }
    ctx = { ...ctx, auditFrom: t };
  }
  const dirs = {
    stateDir: values["state-dir"] ?? defaultStateDir(ctx.env),
    beadsDir: values["beads-dir"] ?? ctx.env("BATON_BEADS_DIR"),
    batonPath: ctx.batonPath,
  };
  switch (cmd) {
    case "next": {
      if (values.as !== "worker" && values.as !== "orchestrator") {
        throw new UsageError("next: --as worker|orchestrator are the roles in this build");
      }
      if (!values.session) throw new UsageError("next: --session is required");
      // Only the orchestrator's own `next` knows the calling Claude session IS the orchestrator;
      // decided on the parsed role, so `--as=orchestrator` and any option order behave alike.
      if (values.as === "orchestrator") ctx = withClaudeSessionId(ctx);
      if (values["user-actor"]?.some((a) => a.trim() === "" || a.trim() !== a)) {
        throw new UsageError(
          "next: --user-actor needs a non-empty actor name without surrounding spaces",
        );
      }
      if (values["user-actor"]?.length && !dirs.beadsDir) {
        throw new UsageError("next --user-actor needs --beads-dir (the journal to read)");
      }
      return await cmdNext(
        ctx,
        dirs,
        values.as,
        values.session,
        values["claude-dir"],
        values["user-actor"],
      );
    }
    case "done": {
      if (rest.length !== 1) throw new UsageError("done: exactly one action id");
      if (values.result === undefined) throw new UsageError("done: --result is required");
      return await cmdDone(ctx, dirs, rest[0], values.result, values.file, {
        criteria: values.criteria,
        due: values.due,
        answer: values.answer,
        recheck: values.recheck,
      });
    }
    case "other-handled": {
      if (rest.length !== 1 || !values.session) {
        throw new UsageError("other-handled <turn> --session <name>");
      }
      return await cmdOtherHandled(ctx, dirs, rest[0], values.session);
    }
    case "event-disposed": {
      if (rest.length !== 2 || !values.session) {
        throw new UsageError("event-disposed <journal-id> <request|none> --session <name>");
      }
      return await cmdEventDisposed(ctx, dirs, rest[0], rest[1], values.session);
    }
    case "usage": {
      if (rest[0] !== "collect" || rest.length !== 1 || !values.file) {
        throw new UsageError("usage collect --file <usage_gate.ts --json output; /dev/stdin>");
      }
      return await cmdUsageCollect(ctx, dirs, values.file);
    }
    case "report":
      return await cmdReport(ctx, dirs, {
        telemetry: values.telemetry,
        supplied: values.supplied,
        l3Events: values["l3-events"],
        userActors: values["user-actor"],
        since: values.since,
        manualSessions: values["manual-session"],
        gateWaits: values["gate-wait"],
        containerEpics: values["container-epic"],
        beadsEvents: values["beads-events"],
        unrecordedSupport: values["unrecorded-support"],
      });
    case "request": {
      const op = rest[0];
      if (op === "accept" || op === "reject" || op === "withdraw") {
        if (rest.length !== 2 || !values.by) {
          throw new UsageError(
            "request: accept|reject|withdraw <request-id> --by <actor> [--test] --session <name>",
          );
        }
        if (!values.session) throw new UsageError(`request ${op}: --session is required`);
        if (!dirs.beadsDir) throw new UsageError(`request ${op} needs --beads-dir`);
        return await cmdRequestDecide(ctx, dirs, op, rest[1], {
          by: values.by,
          test: values.test === true,
          session: values.session,
          userActors: values["user-actor"],
        });
      }
      if (op !== "plan" || rest.length < 3) {
        throw new UsageError(
          "request: plan <request-id> <task-id>... --session <name> | accept|reject <request-id> --by <actor>",
        );
      }
      if (!values.session) throw new UsageError("request plan: --session is required");
      if (!dirs.beadsDir) throw new UsageError("request plan needs --beads-dir");
      return await cmdRequestPlan(ctx, dirs, rest[1], rest.slice(2), values.session);
    }
    case "task": {
      const [op, id] = rest;
      if ((op !== "start" && op !== "unblock" && op !== "take") || !id || rest.length !== 2) {
        throw new UsageError("task: start|unblock|take <task-id>");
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
    case "worker": {
      if (rest.length !== 1 || rest[0] !== "rollover") {
        throw new UsageError("worker: rollover --session <name> --reason <1|2>");
      }
      if (!values.session) throw new UsageError("worker rollover: --session is required");
      if (values.reason !== "1" && values.reason !== "2") {
        throw new UsageError("worker rollover: --reason is 1 or 2");
      }
      return await cmdWorkerRollover(ctx, dirs, values.session, values.reason === "1" ? 1 : 2);
    }
    case "epic": {
      if (rest.length !== 2 || rest[0] !== "close") {
        throw new UsageError("epic: close <epic> --session <name>");
      }
      if (!/^[A-Za-z0-9._][A-Za-z0-9._-]*$/.test(rest[1])) {
        throw new UsageError(
          "epic close: the epic id may contain only letters, digits, '.', '_' and '-'",
        );
      }
      if (!values.session) throw new UsageError("epic close: --session is required");
      return await cmdEpicClose(ctx, dirs, rest[1], values.session);
    }
    case "session": {
      if (rest.length !== 2 || rest[0] !== "retire") {
        throw new UsageError("session: retire <id>");
      }
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(rest[1])) {
        throw new UsageError(
          "session retire: the id may contain only letters, digits, '.', '_' and '-'",
        );
      }
      return await cmdSessionRetire(ctx, dirs, rest[1]);
    }
    case "day": {
      if (rest.length !== 1) {
        throw new UsageError("day: e1..e8|s1..s10|rollover|status");
      }
      if (values.record !== undefined && !/^[A-Za-z0-9-]+$/.test(values.record)) {
        throw new UsageError("--record is a record id (letters, digits, '-')");
      }
      if (values.worker !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(values.worker)) {
        throw new UsageError("--worker may contain only letters, digits, '.', '_' and '-'");
      }
      if (values.item !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(values.item)) {
        throw new UsageError("--item may contain only letters, digits, '.', '_', ':' and '-'");
      }
      return await cmdDay(ctx, dirs, rest[0], values.record, values.session, {
        worker: values.worker,
        item: values.item,
        claude: values["claude-dir"],
      });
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
    handledCommands: await readPolicyHandledCommands(dirs.stateDir, ctx.readFile),
    from: ctx.auditFrom,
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
  // L5 (spec §3.1): the usage figures this tick saw, or `unknown` with the reason; one record per
  // tick, also while the trigger is disabled (a shutdown or start in progress still ticks here).
  try {
    await log.usage("tick", await readUsage(dirs.stateDir, ctx.clock(), ctx.readFile));
  } catch { /* recording must not stop the tick */ }
  // bt-rcq.31: request states that follow from the tasks (start_work, submit)
  await advanceRequests(ctx, dirs, "baton", log);
  // The day end disables the periodic trigger (E7): while it is off, the ordinary worker pass of
  // `tick` is silent (S9 of the day start enables it again). A shutdown or day start that is still
  // in progress is NOT silenced: E7 turns the trigger off before it is done, so a failed E7, E8, S1-S9
  // is retried by this tick and the orchestrator is woken for the step that is pending.
  if (!(await readSwitch(dirs.stateDir, "trigger")).enabled) {
    const day = await dayTick(ctx, dirs, runtime, claude);
    let orchestrators: unknown[] = [];
    if (dirs.beadsDir && runtime && await machineInProgress(dirs)) {
      orchestrators = await notifyOrchestrators(affectedDeps(ctx, dirs, claude, runtime));
    }
    ctx.out(
      JSON.stringify({
        at: ctx.clock().toISOString(),
        trigger: "disabled",
        ...(orchestrators.length ? { orchestrators } : {}),
        ...(day ? { day } : {}),
      }),
    );
    return 0;
  }
  // E3 of a day end / away is driven here, before the notifies, so a worker it stops is not woken
  // and the orchestrator is woken for what comes after.
  const day = await dayTick(ctx, dirs, runtime, claude);
  const registry = new SessionRegistry(`${dirs.stateDir}/sessions.json`);
  const sessions = await registry.list();
  const configDir = claudeDir(ctx, claude);
  const paths = new Map(sessions.map((r) => [r.id, transcriptPathFor(r, configDir)]));
  // The caller of this tick, when it is a Claude session: only its own record may borrow the pane.
  const caller = withClaudeSessionId(ctx).env("CLAUDE_SESSION_ID");
  const result = await runTick({
    ownPane: (r) =>
      ownPaneOf(
        r,
        caller !== undefined && r.env["CLAUDE_SESSION_ID"] === caller,
        ctx.env("HERDR_PANE_ID"),
      ),
    clock: ctx.clock,
    newId: ctx.newId,
    sessions: registry,
    makeStore: (session) => storeFor(ctx, dirs, session),
    readStop: () => readLifecycleStop(dirs.stateDir),
    readRecord: () => readLifecycleRecord(dirs.stateDir),
    readContext: async (s) =>
      (await readWorkerContext(dirs.stateDir, s, ctx.clock(), ctx.readFile)).context,
    attachEpics: attachEpicsFor(ctx, dirs),
    log,
    notifier,
    tickState: new FileTickState(`${dirs.stateDir}/tick-state.json`),
    activityAfter: (session, since) => {
      const p = paths.get(session);
      return p ? firstActivityAfter(p, since) : Promise.resolve(null);
    },
    audit: async () => (ctx.runAudit ?? runAudit)(await auditDeps(ctx, dirs, claude)),
    jev: {
      config: await loadJevConfig(dirs.stateDir),
      port: ctx.makeJevPort?.() ?? unavailableJevPort,
    },
  });
  // The orchestrator is pushed too, but only when its decision is a DISPATCH (never for WAIT).
  let orchestrators: unknown[] = [];
  if (dirs.beadsDir && runtime) {
    orchestrators = await notifyOrchestrators(affectedDeps(ctx, dirs, claude, runtime));
  }
  ctx.out(
    JSON.stringify({
      ...result,
      ...(orchestrators.length ? { orchestrators } : {}),
      ...(day ? { day } : {}),
    }),
  );
  return 0;
}

/**
 * True while the day machine is at a step: E1-E8 (a shutdown that has not finished), S1-S10 (a day
 * start or return) or RollingOver. The orchestrator is woken for the pending step, also while the
 * trigger is off.
 */
async function machineInProgress(dirs: Dirs): Promise<boolean> {
  try {
    const d = await readDay(dirs.stateDir);
    return /^(E[1-8]|S(10|[1-9])|RollingOver)$/.test(d.phase) && d.record !== null;
  } catch {
    return false;
  }
}

/**
 * The pass of `tick` over the day machine: E3 when the machine is there; a step of any other
 * phase (E, S or the rollover) only when its last attempt failed; nothing otherwise.
 */
async function dayTick(
  ctx: CliContext,
  dirs: Dirs,
  runtime: RuntimeAdapter | undefined,
  claude?: string,
): Promise<{ phase: string; lines: string[]; error?: string } | undefined> {
  let state: DayState;
  try {
    state = await readDay(dirs.stateDir);
  } catch (e) {
    return { phase: "unreadable", lines: [], error: e instanceof Error ? e.message : String(e) };
  }
  const m = /^(?:E([1-8])|S(10|[1-9]))$/.exec(state.phase);
  const step =
    (m ? m[1] ? `e${m[1]}` : `s${m[2]}` : state.phase === "RollingOver" ? "rollover" : undefined) as
      | DayStepName
      | StartStepName
      | undefined;
  if (!step || !state.record) return undefined;
  // E3 is the tick's; any other step is retried here when its last attempt failed (a REPORT was
  // written and the orchestrator waits): "the next tick retries from it" (Appendix A).
  if (step !== "e3" && !(state.failed && state.failed.step === step)) return undefined;
  const out = await runStep(
    await dayDepsFor(ctx, dirs, runtime, claude),
    step,
    { session: "tick" },
    { record: state.record },
  );
  return {
    phase: out.phase ?? state.phase,
    lines: out.lines,
    ...(out.error ? { error: out.error } : {}),
  };
}

async function dayDepsFor(
  ctx: CliContext,
  dirs: Dirs,
  runtime: RuntimeAdapter | undefined,
  claude?: string,
): Promise<DayDeps> {
  return {
    stateDir: dirs.stateDir,
    log: logFor(ctx, dirs),
    clock: ctx.clock,
    newId: ctx.newId,
    newUuid: ctx.newUuid,
    registry: new SessionRegistry(`${dirs.stateDir}/sessions.json`),
    runtime,
    lock: gateLockFor(ctx, dirs),
    readUsage: () => readUsage(dirs.stateDir, ctx.clock(), ctx.readFile),
    fiveHourLimit: (await readPolicy(dirs.stateDir, ctx.readFile)).fiveHourLimit,
    claudeSessionId: ctx.env("CLAUDE_SESSION_ID"),
    cwd: ctx.cwd?.(),
    read: ctx.readFile,
    // S3: the same code path as `baton audit` (the cursor store records what it caught up)
    audit: async () => (ctx.runAudit ?? runAudit)(await auditDeps(ctx, dirs, claude)),
    listTimed: dirs.beadsDir
      ? (now) =>
        (ctx.makeTimedReader?.({ beadsDir: dirs.beadsDir! }) ??
          ((n: Date) => readTimed(dirs.beadsDir!, "baton", n)))(now)
      : undefined,
    taskInfo: dirs.beadsDir
      ? async (id) => {
        const store = storeFor(ctx, dirs, "baton");
        if (!store.getDispatchTask) throw new Error("the task store cannot read a single task");
        const t = await store.getDispatchTask(id);
        return !t ? { status: "missing", holder: "none", assignee: "" } : {
          status: t.status === "Closed" ? "closed" : "open",
          holder: t.holder,
          assignee: t.assignee,
        };
      }
      : undefined,
    // S8: the model's orchestrator `release` for a holder that is gone (guarded on that holder)
    releaseTask: dirs.beadsDir
      ? async (id, holder) => {
        const out = await storeFor(ctx, dirs, "baton").apply(
          id,
          { name: "release", params: { actor: "Orch", holder_gone: true } },
          { expectAssignee: holder },
        );
        if (!out.ok) throw new Error(`the task ${id} could not be released: ${out.reason}`);
      }
      : undefined,
    verifyGates: dirs.beadsDir
      ? async () => {
        const views = await gatePortFor(ctx, dirs, "baton", await gateHumanFor(ctx, dirs)).list();
        const bad = views.filter((v) => !v.valid && v.beadsStatus !== "closed");
        if (bad.length > 0) {
          throw new Error(
            `open gate task(s) cannot be read as a valid gate: ${bad.map((v) => v.id).join(", ")}`,
          );
        }
        return views.filter((v) => v.valid && v.state === "open").map((v) => v.id);
      }
      : undefined,
    heldTasks: dirs.beadsDir
      ? async (workers) => {
        const out: { worker: string; task: string }[] = [];
        for (const w of workers) {
          for (const t of await storeFor(ctx, dirs, w).listSessionTasks()) {
            if (t.state.status !== "Closed") out.push({ worker: w, task: t.id });
          }
        }
        return out;
      }
      : undefined,
    openGates: async () => {
      if (!dirs.beadsDir || !gatesEverOpened(await logFor(ctx, dirs).events())) return [];
      const views = await gatePortFor(ctx, dirs, "baton", await gateHumanFor(ctx, dirs)).list();
      // An open gate task that does not read as a valid gate (tampered, foreign, unreadable) is
      // never dropped: the handoff cannot name it, so E6 fails closed. A gate closed outside baton
      // is not waiting for the user and does not block.
      const bad = views.filter((v) => !v.valid && v.beadsStatus !== "closed");
      if (bad.length > 0) {
        throw new Error(
          `open gate task(s) cannot be read as a valid gate: ${
            bad.map((v) => `${v.id} (${v.problems.join("; ")})`).join(", ")
          }; nothing was written to the handoff`,
        );
      }
      return views.filter((v) => v.valid && v.state === "open").map((v) => v.id);
    },
    runHook: ctx.runHook,
  };
}

const DAY_STEPS = ["e1", "e2", "e3", "e4", "e5", "e6", "e7", "e8", ...START_STEPS, "rollover"];

/**
 * `baton day <step>`: one step of the day end / away machine (src/day/steps.ts) or of the day
 * start / return / rollover (src/day/start.ts).
 */
async function cmdDay(
  ctx: CliContext,
  dirs: Dirs,
  sub: string,
  record: string | undefined,
  session: string | undefined,
  more: { worker?: string; item?: string; claude?: string } = {},
): Promise<number> {
  if (sub === "status") {
    const d = await readDay(dirs.stateDir);
    ctx.out(
      JSON.stringify({
        phase: d.phase,
        mode: d.mode,
        record: d.record,
        e3_deadline: d.e3_deadline,
        unconfirmed: d.unconfirmed,
        handoff: d.handoff,
        failed: d.failed,
      }),
    );
    return 0;
  }
  if (!DAY_STEPS.includes(sub)) throw new UsageError(`day: unknown step ${sub}`);
  const step = sub as DayStepName | StartStepName;
  const log = logFor(ctx, dirs);
  // The open RUN / ROLLOVER action this call executes, if any: it is marked started like a
  // `baton task` RUN. The printed line may carry `--item` (S8).
  const printed = record
    ? `baton day ${step} --record ${record}${more.item ? ` --item ${more.item}` : ""}`
    : undefined;
  let under: ActionRecord | undefined;
  if (printed) {
    for (const a of (await log.actions()).values()) {
      if (
        (a.kind === "RUN" || a.kind === "ROLLOVER") && !a.done_at &&
        (a.commands.includes(printed) ||
          (!more.item && a.commands.some((c) => c.startsWith(`${printed} --item `))))
      ) under = a;
    }
  }
  const who: StepCaller = {
    actionId: under?.id ?? null,
    session: under?.session ?? session ?? "baton",
  };
  const out = await runStep(
    await dayDepsFor(ctx, dirs, runtimeFor(ctx, dirs), more.claude),
    step,
    who,
    { record, worker: more.worker, item: more.item },
  );
  if (under && !under.started_at) await log.started(under.id);
  for (const l of out.lines) ctx.out(l);
  if (!out.ok) {
    ctx.err(`baton: ${out.error ?? "the step failed"}`);
    return 1;
  }
  return 0;
}

interface Dirs {
  /** See `CliContext.batonPath`. */
  batonPath?: string;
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

/**
 * Attaches the facts of each started EPIC (children, PR states, a PLAN begun) to a worker's tasks:
 * the ONE read every worker decision uses (`next`, tick, notify, the rollover re-check), so they all
 * decide the same. A read that fails leaves the EPIC unknown (held), never failing the caller.
 */
function attachEpicsFor(ctx: CliContext, dirs: Dirs) {
  const read = ctx.readFile ?? ((p: string) => Deno.readTextFile(p));
  return async (session: string, tasks: TaskView[]): Promise<TaskView[]> =>
    attachEpicFacts({
      store: storeFor(ctx, dirs, session),
      pr: ctx.makePrPort?.(),
      prDeadlineMs: ctx.prDeadlineMs,
      // only an EPIC that is started and held needs the scope (the policy is read once per call)
      scopeLabel: tasks.some((t) => t.type === "epic")
        ? (await readPolicy(dirs.stateDir, read)).scopeLabel
        : undefined,
      events: () => logFor(ctx, dirs).events(),
    }, tasks);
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
  opts: {
    telemetry?: string;
    supplied?: string;
    l3Events?: string;
    userActors?: string[];
    since?: string;
    manualSessions?: string[];
    gateWaits?: string[];
    containerEpics?: string[];
    beadsEvents?: string;
    unrecordedSupport?: string[];
  },
): Promise<number> {
  const declared = new Map<string, number>();
  for (const raw of opts.unrecordedSupport ?? []) {
    const m = /^([^=]+)=(\d{1,6})$/.exec(raw);
    if (!m || !validId(m[1])) {
      throw new UsageError(
        `report: --unrecorded-support needs <epic>=<n> with n a non-negative integer: ${raw}`,
      );
    }
    if (declared.has(m[1])) {
      throw new UsageError(`report: --unrecorded-support names ${m[1]} twice`);
    }
    declared.set(m[1], Number(m[2]));
  }
  if (opts.containerEpics?.some((e) => !validId(e))) {
    throw new UsageError("report: --container-epic needs a task id");
  }
  if (opts.since !== undefined && !isRfc3339(opts.since)) {
    throw new UsageError("report: --since needs an RFC 3339 date-time with an explicit zone");
  }
  const gateWaits = (opts.gateWaits ?? []).map((raw) => {
    const [gate, start, end, ...extra] = raw.split(",");
    const bad = !gate || !start || !isRfc3339(start) || extra.length > 0 ||
      (end !== undefined && end !== "" && !isRfc3339(end)) ||
      (end !== undefined && end !== "" && Date.parse(end) < Date.parse(start));
    if (bad) {
      throw new UsageError(
        `report: --gate-wait needs <gate-id>,<start RFC3339>[,<end RFC3339 not before start>]: ${raw}`,
      );
    }
    return { gate, start, ...(end ? { end } : {}) };
  });
  const read = ctx.readFile ?? ((p: string) => Deno.readTextFile(p));
  const log = logFor(ctx, dirs);
  const events = await log.events();
  const audit = await new AuditStore(dirs.stateDir).records();
  const requests = dirs.beadsDir
    ? await new RequestStore({
      beadsDir: dirs.beadsDir,
      session: "report",
      clock: ctx.clock,
      runner: ctx.bdRunner,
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
  let policyActors: string[] = [];
  if (opts.l3Events && opts.userActors?.length) {
    throw new UsageError("report: give --l3-events or --user-actor, not both");
  }
  if (opts.userActors?.some((a) => a.trim() === "")) {
    throw new UsageError("report: --user-actor needs a non-empty actor name");
  }
  if (opts.l3Events) {
    try {
      l3Events = JSON.parse(await read(opts.l3Events));
    } catch {
      l3Events = null;
    }
  } else if (
    opts.userActors?.length ||
    (dirs.beadsDir &&
      (policyActors = await readPolicyUserActors(dirs.stateDir, ctx.readFile)).length)
  ) {
    // no file: read the user's events from the beads events journal of the live DB; the actors are
    // the ones named, else the `userActors` of dispatch-policy.json (the ones `next` references)
    if (!dirs.beadsDir) {
      throw new UsageError("report --user-actor needs --beads-dir (the journal to read)");
    }
    try {
      l3Events = await readUserL3Events(
        dirs.beadsDir,
        opts.userActors?.length ? opts.userActors : policyActors,
        ctx.bdRunner,
      );
    } catch (e) {
      // unreadable journal = not observed (R2, R3, R15 stay unknown), said once
      ctx.err(
        `WARNING: the beads events journal was not read (${
          e instanceof Error ? e.message : String(e)
        }); user-authored L3 events not observed`,
      );
      l3Events = null;
    }
  }
  // policy.json: absent or unreadable = the flag is unknown.
  let policy: Policy | undefined;
  try {
    const p = JSON.parse(await read(`${dirs.stateDir}/policy.json`));
    if (typeof p === "object" && p !== null && !Array.isArray(p)) policy = p as Policy;
  } catch { /* absent */ }
  // R11 (3): an unreadable export is passed as null (unknown), never as no events.
  let beadsEvents: string | null | undefined;
  if (opts.beadsEvents !== undefined) {
    try {
      beadsEvents = await read(opts.beadsEvents);
    } catch {
      beadsEvents = null;
    }
  }
  const userActors = opts.userActors?.length
    ? opts.userActors
    : await readPolicyUserActors(dirs.stateDir, ctx.readFile);
  const ticksObserved = events.filter((e) => e.type === "stall").length;
  // The rule store as it is (a missing file is an empty store); an unreadable or malformed one is
  // `undefined`, which makes the rows that need it `unknown`, never a pass.
  let rules: Awaited<ReturnType<RuleStore["list"]>> | undefined;
  try {
    rules = await new RuleStore(`${dirs.stateDir}/rules.json`).list();
  } catch {
    rules = undefined;
  }
  const rows = computeReport({
    rules,
    now: ctx.clock().toISOString(),
    events,
    audit,
    requests,
    telemetry,
    sessions: registry.map((r) => ({ id: r.id, telemetryId: r.env["CLAUDE_SESSION_ID"] ?? r.id })),
    ticksObserved,
    // L1 is read in full above: the dispatch holds it records are the observed ones (R13).
    delays: dispatchDelaysFrom(events),
    supplied,
    l3Events,
    policy,
    since: opts.since,
    manualSessions: opts.manualSessions,
    gateWaits,
    containerEpics: opts.containerEpics,
    beadsEvents,
    unrecordedSupport: declared,
    userActors,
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

/**
 * What an orchestrator `next` holds while it routes scenes and issues the action: the ONE gate
 * lock (taken after RECEIVE and the stop were decided, released when the action is printed), and
 * the open gate action another `next` issued before the lock was ours.
 */
interface NextHold {
  release?: () => Promise<void>;
  fresh?: ActionRecord;
}

/** Bound of the L4 state read `next` makes of its own session (a tick's read is longer). */
const NEXT_STATE_READ_TIMEOUT_MS = 5_000;

async function cmdNext(
  ctx: CliContext,
  dirs: Dirs,
  role: "worker" | "orchestrator",
  session: string,
  claude: string | undefined,
  userActors?: string[],
): Promise<number> {
  const hold: NextHold = {};
  try {
    return await cmdNextHeld(ctx, dirs, role, session, claude, hold, userActors);
  } finally {
    await hold.release?.().catch(() => {});
  }
}

async function cmdNextHeld(
  ctx: CliContext,
  dirs: Dirs,
  role: "worker" | "orchestrator",
  session: string,
  claude: string | undefined,
  hold: NextHold,
  userActors?: string[],
): Promise<number> {
  const log = logFor(ctx, dirs);

  // L6 (spec §3.1): the orchestrator that runs `next` is a session of the system, so it has a
  // registry record from its first `next` (idempotent: an existing record, and any handle on it,
  // is kept). Recording must not break `next`: a failure is a WARNING, and the next call retries.
  if (role === "orchestrator") {
    try {
      await ensureOrchestrator(
        {
          registry: new SessionRegistry(`${dirs.stateDir}/sessions.json`),
          claudeSessionId: ctx.env("CLAUDE_SESSION_ID"),
          cwd: ctx.cwd?.(),
        },
        session,
      );
    } catch (e) {
      ctx.err(
        `WARNING: the orchestrator session was not registered (${
          e instanceof Error ? e.message : String(e)
        })`,
      );
    }
  }

  // L5 (spec §3.1): the usage figures this `next` saw, or `unknown` with the reason; one record per
  // call, also when the open action is printed again. Best effort: it never fails `next`.
  try {
    await log.usage("next", await readUsage(dirs.stateDir, ctx.clock(), ctx.readFile));
  } catch { /* recording must not break `next` */ }

  // L4 (spec §3.1): the adapter state of this session, as `tick` records it for each registered
  // one: `not_read` with the reason when it has no handle (a self-registered orchestrator) or is
  // gone. The read is bounded; best effort, it never fails `next`.
  try {
    const rec = await new SessionRegistry(`${dirs.stateDir}/sessions.json`).get(session);
    // A self-registered orchestrator has no handle in L6 (a notify to it stays skipped), but it
    // runs in a Herdr pane its own process env names: read that pane for L4, read-only, without
    // storing it as a handle (bt-rcq.55 L4: the orchestrator's state was `not_read`).
    const ownPane = rec
      ? ownPaneOf(rec, role === "orchestrator", ctx.env("HERDR_PANE_ID"))
      : undefined;
    const reading = rec
      ? await readSessionState(
        ownPane ? { ...rec, handle: ownPane } : rec,
        runtimeFor(ctx, dirs),
        ctx.clock,
        NEXT_STATE_READ_TIMEOUT_MS,
      )
      : { state: "not_read", reason: "session not registered", at: ctx.clock().toISOString() };
    await log.runtime({
      session,
      state: reading.state,
      at: reading.at,
      ...(reading.reason ? { reason: reading.reason } : {}),
    });
  } catch { /* recording must not break `next` */ }

  // A lifecycle stop (spec §3.2 step 0) comes before any action, so it also comes before
  // re-printing an open one; the open action stays open and `done` for it still works.
  const stop = await readLifecycleStop(dirs.stateDir);
  const stopRecord = stop ? await readLifecycleRecord(dirs.stateDir) : undefined;
  // Idempotent while an action is open: print the same action again.
  // The orchestrator's open RECEIVE survives a stop: the user's `return` must be receivable.
  let open = await log.openAction(session);
  // The orchestrator's open day-step RUN is decided afresh like a DISPATCH: RECEIVE and the stop
  // are not blocked behind it, it is printed again only when the decision selects the same step
  // of the same record, and closed as superseded otherwise (never left open, never printed stale).
  let reopen: typeof open = null;
  if (role === "orchestrator" && isDayRun(open)) {
    reopen = open;
    open = null;
  }
  if (stop && !(role === "orchestrator" && open?.kind === "RECEIVE")) open = null;
  // An open WORK is re-printed only while its premise holds: the task is still this session's
  // and in progress. If it was released, taken back, blocked or closed elsewhere, the action is
  // closed as `superseded` (recorded in L1) so it cannot wedge `next` forever. `tick` applies
  // the same check (src/tick/premise.ts).
  // (An orchestrator's open `WORK judge` is about a SCENE, not a task: it is never checked against
  // the task store, which would read it before RECEIVE and find no such task. It takes the `reopen`
  // path below, like an open ASK.)
  const openJudge = role === "orchestrator" && isJudgeAction(open);
  if (open && !openJudge && !(await openActionHolds(open, () => storeFor(ctx, dirs, session)))) {
    await log.done(open.id, "superseded");
    open = null;
  }
  // An open DISPATCH is re-printed only while its task is still in the dispatch queue; once the
  // handoff happened (or the task left the queue another way) it is superseded the same way. The
  // orchestrator does this AFTER the decision (below: it is re-printed only when the decision
  // selects the same DISPATCH, else superseded), so no task-store read comes before RECEIVE.
  if (open?.kind === "DISPATCH" && role !== "orchestrator" && dirs.beadsDir) {
    const t = await readDispatchTask(storeFor(ctx, dirs, session), open.task ?? "");
    const scope = (await readPolicy(dirs.stateDir, ctx.readFile)).scopeLabel;
    if (!t || ineligibleReason(t, scope) !== undefined) {
      await log.done(open.id, "superseded");
      open = null;
    }
  }
  // A still-eligible open DISPATCH is not re-printed on its own: the normal decision (RECEIVE >
  // stop > DISPATCH with the throttle and EPIC checks > WAIT) runs first, so a human turn, a stop
  // or a usage threshold crossed since it was issued is never blocked behind it. The open one is
  // re-printed only when that decision selects the very same DISPATCH again.
  // An open ASK or RULE_REVIEW is treated the same way: RECEIVE and the stop come first, and
  // neither action blocks them. It is re-printed when the decision selects it again and otherwise
  // left open (it comes back once what outranked it is done).
  if (
    role === "orchestrator" &&
    (open?.kind === "DISPATCH" || open?.kind === "ASK" || open?.kind === "RULE_REVIEW" ||
      open?.kind === "RETIRE" || openJudge)
  ) {
    reopen = open;
    open = null;
  }
  // A worker's open ROLLOVER is decided afresh too: it is re-printed only while the predicate still
  // selects the very same line (a task that arrived since, or evidence that went stale, closes it
  // as superseded), so it never sends the worker to a `worker rollover` that would refuse.
  // A PLAN or CLOSE_EPIC is the same: computed from the epic's children (and PRs), so it is
  // re-printed only while it is still the decision.
  if (role === "worker" && open && isRedecidedKind(open.kind)) {
    reopen = open;
    open = null;
  }
  await nextStalls(ctx, dirs, claude, log, session, "before", { kind: "" });
  if (open && !isTurnEndKind(open.kind)) {
    await nextStalls(ctx, dirs, claude, log, session, "after", { kind: open.kind, open });
    await print(ctx, dirs, open, true);
    return 0;
  }

  // With a stop active the action does not depend on task state: no store access, so the
  // shutdown instruction survives a task-store outage.
  let action: Action;
  let input: unknown;
  let refs: string[] | undefined;
  let usageNote: string | undefined;
  /** An EPIC over its lifetime limit holds work back: the WAIT then promises no wake-up. */
  let lifetimeHeld = false;
  const ruleLines: string[] = [];
  let issueId: string | undefined;
  if (role === "orchestrator") {
    const d = await orchestratorDecisionFor(ctx, dirs, session, claude, stop, true, {
      hold,
      seenOpen: reopen?.id,
    });
    // another `next` issued a gate action while this one waited for the lock: it is that action
    // that is open now, and the decision is checked against it like any re-print
    if (hold.fresh) reopen = hold.fresh;
    action = d.action;
    input = d.input;
    refs = d.refs;
    issueId = d.issueId;
    ruleLines.push(...(d.notes ?? []));
    // A turn a rule settled is never dropped silently: say so once (dedupe on the handled exec).
    const settledEvents = await log.events();
    const settled = unshownRuleSettled(settledEvents, adoptedSessions(settledEvents, session));
    for (const t of settled) {
      ruleLines.push(`turn ${t.turn} settled by rule ${t.rule}: ${t.outcome}`);
      await log.exec({ id: null, session, command: `${RULE_SETTLED_SHOWN} ${t.turn}`, ok: true });
    }
    // The usage reading is reported on every orchestrator `next`; `unknown` is never silent.
    if (d.view) {
      usageNote = describeUsage(d.view.usage);
      // Each held-back EPIC is named with its count. Only a container EPIC has a time when the
      // count can drop; a lifetime limit never resets, so it prints none.
      // Whatever reason the WAIT carries (the first held task in dispatch order decides it).
      if (action.kind === "WAIT" && DISPATCH_WAIT_REASONS.includes(action.source)) {
        const limit = d.view.policy.epicLimit;
        for (const h of epicHolds(d.view)) {
          lifetimeHeld ||= h.lifetime;
          usageNote += h.lifetime
            ? `\nepic dispatch limit: EPIC ${h.epic} has ${h.count} dispatches over ` +
              `its whole life (limit ${limit}); this limit does not reset` +
              (d.view.policy.containerEpics?.includes(h.epic)
                ? " (listed in containerEpics, but a worker held it, so it is not a container)"
                : "")
            : `\nepic dispatch limit: container EPIC ${h.epic} has ${h.count} (limit ${limit} ` +
              `per ${d.view.policy.epicWindowMs / 3_600_000} h)` +
              (h.resetAt ? `; the oldest counted dispatch leaves the window at ${h.resetAt}` : "");
        }
      }
    }
  } else {
    // The context evidence is read only here, with no stop (a stop outranks and needs no read); a
    // read that fails is `unknown`, which never gives reason 2 and never fails `next`.
    let context: "near" | "far" | "unknown" = "unknown";
    if (!stop) {
      try {
        context = (await readWorkerContext(dirs.stateDir, session, ctx.clock(), ctx.readFile))
          .context;
      } catch { /* unknown */ }
    }
    const view: WorkerView = {
      session,
      tasks: stop ? [] : await attachEpicsFor(ctx, dirs)(
        session,
        await storeFor(ctx, dirs, session).listSessionTasks(),
      ),
      lifecycleStop: stop,
      lifecycleRecord: stopRecord,
      context,
    };
    action = decide("worker", view);
    // the same snapshot `tick` and the E2 notify record (R14); a STOP carries the record instance
    input = snapshot(session, view);
    // R11(3) groups PLAN actions by the EPIC they are for
    if (action.kind === "PLAN") {
      input = { ...(input as Record<string, unknown>), epic: action.target };
    }
    // R13 reads the predicate that justified a ROLLOVER from the record of the action itself
    if (action.kind === "ROLLOVER") {
      input = {
        ...(input as Record<string, unknown>),
        predicate: {
          reason: action.reason,
          context,
          open_tasks: view.tasks.filter((t) => t.state.status !== "Closed").length,
        },
      };
    }
  }
  if (reopen) {
    const same = reopen.kind === "DISPATCH"
      ? action.kind === "DISPATCH" && action.target === reopen.task &&
        action.to === reopen.detail &&
        action.commands.join("\n") === reopen.commands.join("\n")
      : reopen.kind === "PLAN" || reopen.kind === "CLOSE_EPIC"
      ? stillDecided(reopen, action)
      : reopen.kind === "RUN" || reopen.kind === "ROLLOVER" || reopen.kind === "RETIRE"
      ? action.kind === reopen.kind && action.commands.join("\n") === reopen.commands.join("\n")
      : reopen.kind === "ASK"
      ? action.kind === "ASK" && action.target === reopen.detail
      : reopen.kind === "WORK"
      ? action.kind === "WORK" && action.judge === true && action.task === reopen.task
      : action.kind === "RULE_REVIEW" && detailOf(action) === reopen.detail;
    if (same) {
      await nextStalls(ctx, dirs, claude, log, session, "after", {
        kind: reopen.kind,
        open: reopen,
      });
      await print(ctx, dirs, reopen, true, joinNotes(usageNote, ruleLines));
      return 0;
    }
    if (
      reopen.kind === "DISPATCH" || reopen.kind === "RUN" || reopen.kind === "ROLLOVER" ||
      reopen.kind === "RETIRE" || reopen.kind === "PLAN" || reopen.kind === "CLOSE_EPIC"
    ) {
      await log.done(reopen.id, "superseded");
    } else if (!(await log.actions()).get(reopen.id)?.done_at) {
      // (an ASK the decision just settled by a rule is already closed)
      await closeStaleGateAction(log, reopen);
    }
  }
  const id = (action.kind === "ASK" || isJudgeDecision(action)) && issueId ? issueId : ctx.newId();
  const issuedTask = "task" in action
    ? action.task
    : action.kind === "DISPATCH" || action.kind === "PLAN" || action.kind === "CLOSE_EPIC" ||
        (action.kind === "RULE_REVIEW" && !action.judge)
    ? action.target
    : undefined;
  // R15 (spec §3.1 L3): the user's events on this action's task that no earlier action lists are
  // referenced by this one, the first issued for the task after them. Best effort: a journal that
  // cannot be read is a WARNING (the events then stay unreferenced and R15 says so), never a
  // failed `next`.
  if (issuedTask !== undefined && dirs.beadsDir) {
    const actors = userActors?.length
      ? userActors
      : await readPolicyUserActors(dirs.stateDir, ctx.readFile);
    if (actors.length > 0) {
      try {
        // the log is replayed only when the user has an event on this task
        const events = (await readUserL3Events(dirs.beadsDir, actors, ctx.bdRunner))
          .filter((e) => e.task === issuedTask);
        if (events.length > 0) {
          const listed = new Set<string>();
          for (const a of await log.events()) {
            if (a.type === "issued") { for (const r of a.refs ?? []) listed.add(r); }
          }
          const add = userEventRefsFor(events, issuedTask, ctx.clock().toISOString(), listed);
          if (add.length > 0) refs = [...(refs ?? []), ...add];
        }
      } catch (e) {
        // an actor with no row in the journal yet has no events to list: not a read failure
        if (!(e instanceof NoUserRowsError)) {
          ctx.err(
            `WARNING: the user's L3 events were not read (${
              e instanceof Error ? e.message : String(e)
            }); this action references none of them`,
          );
        }
      }
    }
  }
  // bt-rcq.31: the request the task carries out (its own `request_ref`, else its parent's)
  let issuedRequest: string | undefined;
  if (issuedTask !== undefined && dirs.beadsDir) {
    try {
      issuedRequest = (await new RequestStore({
        beadsDir: dirs.beadsDir,
        session,
        clock: ctx.clock,
        runner: ctx.bdRunner,
      }).requestOfTask(issuedTask)) ?? undefined;
    } catch { /* an action is never held back by the link read */ }
  }
  const rec = await log.issue({
    id,
    role,
    session,
    task: issuedTask,
    ...(issuedRequest !== undefined ? { request: issuedRequest } : {}),
    kind: action.kind,
    detail: detailOf(action),
    commands: action.commands,
    // An ASK also accepts `precedent_hit`: the result baton records when a rule settled the turn
    // while the ASK was open (the agent reports `filled`; baton closes it with this one).
    accepts: action.kind === "ASK" ? [...action.accepts, PRECEDENT_HIT] : action.accepts,
    input,
    refs,
  });
  if (issuedRequest !== undefined) await advanceRequests(ctx, dirs, session, log, issuedRequest);
  // A turn-ending action needs no `done`: it is closed at once so it never blocks the next call.
  if (isTurnEnd(action)) await log.done(id, "none");
  await nextStalls(ctx, dirs, claude, log, session, "after", {
    kind: action.kind,
    open: isTurnEnd(action) ? undefined : (await log.actions()).get(id),
  });
  const { type: _t, ...record } = rec;
  await print(ctx, dirs, record, false, joinNotes(usageNote, ruleLines), lifetimeHeld);
  // bt-rcq.31: after the action is printed, never before: a slow task store must not hold back a
  // RECEIVE or a stop (the orchestrator's high-priority actions are chosen without the task store)
  if (role === "orchestrator") await advanceRequests(ctx, dirs, session, log);
  return 0;
}

/**
 * An ASK or RULE_REVIEW that the decision no longer selects stays open when something outranks
 * it (RECEIVE, the stop, a review, ...), and is closed once its premise is gone: the turn is
 * resolved (an ASK whose own gate was recorded is closed `filled`), or the review is no longer
 * pending. Closing a RULE_REVIEW whose ref is still pending is never done: that would clear it.
 */
async function closeStaleGateAction(log: ActionLog, rec: ActionRecord): Promise<void> {
  const events = await log.events();
  if (rec.kind === "WORK") {
    // An orchestrator's `WORK judge` is stale once its scene was routed (or is gone). The judgment
    // it committed is completed with ITS answer, so the review it owes is raised; any other
    // routing means the judge made no judgment (`superseded`).
    const st = foldScenes(events).states.find((s) => s.scene.id === rec.task);
    if (st?.routed === undefined && st !== undefined) return;
    const by = st?.routed;
    await log.done(
      rec.id,
      by?.by === "llm" && by.action === rec.id && by.outcome ? by.outcome : "superseded",
    );
    return;
  }
  if (rec.kind === "ASK" && rec.detail !== undefined && isSceneRef(rec.detail)) {
    const st = foldScenes(events).states.find((s) => s.scene.id === sceneIdOf(rec.detail!));
    if (st && st.routed === undefined) return;
    const by = st?.routed;
    await log.done(
      rec.id,
      by?.by === "gate" && by.action === rec.id
        ? "filled"
        : by?.by === "rule"
        ? PRECEDENT_HIT
        : "superseded",
    );
    return;
  }
  if (rec.kind === "ASK") {
    const own = events.some((e) =>
      e.type === "exec" && e.id === rec.id && e.command.startsWith(`${OTHER_HANDLED} `)
    );
    if (own) await log.done(rec.id, "filled");
    else if (!pendingOther(events).some((p) => p.turn === rec.detail)) {
      await log.done(rec.id, "superseded");
    }
  } else if (rec.kind === "RULE_REVIEW") {
    if (!pendingReview(events).some((p) => p.ref === rec.detail)) {
      await log.done(rec.id, "superseded");
    }
  }
}

/** The gate store: the injected one (tests) or the real one on the beads dir. */
function gatePortFor(
  ctx: CliContext,
  dirs: Dirs,
  session: string,
  human?: string,
): GatePort {
  const beadsDir = requireBeadsDir(dirs);
  return ctx.makeGateStore
    ? ctx.makeGateStore({ beadsDir, session, userName: human })
    : new GateStore({
      beadsDir,
      session,
      clock: ctx.clock,
      userName: human,
      requireUserName: true,
    });
}

/**
 * The human a gate is assigned to: the first `userActors` of dispatch-policy.json, else `BD_HUMAN`,
 * else `USER` (the order the skill's tools use); none when no one is known, and then no gate is
 * created (bt-rcq.44: the `user` placeholder is nobody's actor, so its gates were never seen).
 */
async function gateHumanFor(ctx: CliContext, dirs: Dirs): Promise<string | undefined> {
  const [first] = await readPolicyUserActors(dirs.stateDir, ctx.readFile);
  if (first) return first;
  for (const name of ["BD_HUMAN", "USER"]) {
    const v = ctx.env(name)?.trim();
    if (v) return v;
  }
  return undefined;
}

/** The ONE lock that serializes every gate writer: ASK done, the user's answer, RULE_REVIEW done. */
const gateLockFor = (ctx: CliContext, dirs: Dirs): GateLock => () =>
  acquireDirLock({
    ...ctx.gateLock,
    dir: `${dirs.stateDir}/locks/gate.lock`,
    what: "the gate lock",
  });

/**
 * The lock `dispatch` holds around its checks and the handoff. Lock order, everywhere: this one
 * FIRST, then the gate lock (dispatch itself takes no gate lock, so no cycle exists).
 */
const dispatchLockFor = (ctx: CliContext, dirs: Dirs): GateLock => () =>
  acquireDirLock({
    ...ctx.gateLock,
    dir: `${dirs.stateDir}/locks/dispatch.lock`,
    what: "the dispatch lock",
  });

/** The gate port of a review that has no gate (an LLM judgment's): any use is a bug. */
const NO_GATES = new Proxy({}, {
  get: (_t, p) => () => {
    throw new Error(`no gate store is used by this review (${String(p)})`);
  },
}) as GatePort;

const rulesFor = (ctx: CliContext, dirs: Dirs) =>
  new RuleStore(`${dirs.stateDir}/rules.json`, { now: ctx.clock });

/**
 * The successor of an allowed mid-day rollover takes the work of the retired predecessor over at its
 * first WRITING `next`, before anything is decided (the successor's name is not known to the
 * rollover step; src/day/adoption.ts is the ONE adoption S8 also uses). Only retired orchestrator
 * records of L6 qualify; a session that is itself retired or was adopted away adopts nothing. A
 * predecessor that cannot be handed over truthfully is left for a later `next` (a WARNING and an L1
 * exec; nothing moved). Idempotent: an adopted session is not offered again. Returns the events.
 */
async function adoptRolloverPredecessors(
  ctx: CliContext,
  dirs: Dirs,
  session: string,
  events: LogEvent[],
): Promise<LogEvent[]> {
  const log = logFor(ctx, dirs);
  const registry = new SessionRegistry(`${dirs.stateDir}/sessions.json`);
  try {
    if (isAdoptedAway(events, session)) return events;
    const day = await readDay(dirs.stateDir);
    if (day.phase !== "Running" || !day.record) return events;
    const me = await registry.get(session);
    if (me && (me.state === "retired" || me.state === "retiring")) return events;
    if (
      (await earlierOrchestrators({ log, registry }, session, events, { onlyRetired: true }))
        .length === 0
    ) {
      return events;
    }
    const release = await gateLockFor(ctx, dirs)();
    try {
      await ensureOrchestrator(
        { registry, claudeSessionId: ctx.env("CLAUDE_SESSION_ID"), cwd: ctx.cwd?.() },
        session,
      );
      await adoptEarlierOrchestrators({ log, registry }, session, day.record, {
        onlyRetired: true,
      });
    } finally {
      await release().catch(() => {});
    }
    return await log.events();
  } catch (e) {
    const m = e instanceof Error ? e.message : String(e);
    ctx.err(`WARNING: the work of the rolled-over predecessor was not adopted (${m}); retried`);
    try {
      const seen = events.some((x) =>
        x.type === "exec" && x.command === "rollover_adopt" && x.session === session &&
        x.detail === m
      );
      if (!seen) {
        await log.exec({ id: null, session, command: "rollover_adopt", ok: false, detail: m });
      }
    } catch { /* recording must not break `next` */ }
    return events;
  }
}

/**
 * What `next --as orchestrator` decides: RECEIVE, then the lifecycle stop, then RULE_REVIEW, then
 * ASK, then DISPATCH, else WAIT. `refresh` marks the `next` path: it re-runs the audit first and
 * is the only path that WRITES (the precedent lookup and its hit, the `gate_closed` sync); the
 * notify path decides on the cached evidence, read-only. The same function serves both, so the
 * input snapshot of a notify equals the one `next` records (R14).
 */
async function orchestratorDecisionFor(
  ctx: CliContext,
  dirs: Dirs,
  session: string,
  claude: string | undefined,
  stop: StopReason | undefined,
  refresh: boolean,
  lockWith?: { hold: NextHold; seenOpen: string | undefined },
): Promise<
  {
    action: Action;
    input: unknown;
    refs?: string[];
    view?: DispatchView;
    issueId?: string;
    notes?: string[];
  }
> {
  const log = logFor(ctx, dirs);
  let events = await log.events();
  if (refresh) events = await adoptRolloverPredecessors(ctx, dirs, session, events);
  const referenced = new Set<string>();
  // A RECEIVE the day start's S8 closed `superseded` (it handed a predecessor's work over) made no
  // classification: it does not reference its turn, so the turn is offered again to the session
  // that owns it now (the ONE re-offer mechanism; a RECEIVE closed any other way stays referenced).
  const supersededIds = new Set<string>();
  for (const e of events) {
    if (e.type === "done" && e.result === "superseded") supersededIds.add(e.id);
  }
  for (const e of events) {
    if (e.type === "issued") {
      // A RECEIVE's refs list every turn it accounts for (R15 evidence), but only its target is
      // taken off the queue: each other turn still needs its own RECEIVE and token.
      if (e.kind === "RECEIVE") {
        if (e.detail && !supersededIds.has(e.id)) referenced.add(e.detail);
      } else for (const r of e.refs ?? []) referenced.add(r);
    }
    if (e.type === "receive_class") referenced.add(e.turn);
  }
  // The session names whose work this session owns: itself and what it adopted at a day start.
  const owned = adoptedSessions(events, session);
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
  const auditRecords = await new AuditStore(dirs.stateDir).records();
  const turns = auditRecords.flatMap((r) =>
    r.type === "human_turn" ? [{ id: r.key, session: r.session, at: r.at }] : []
  );
  const turnInfo = new Map(
    auditRecords.flatMap((r) =>
      r.type === "human_turn"
        ? [
          [r.key, {
            at: r.at,
            text_hash: r.text_hash,
            ...(r.command && r.arg ? { command: r.command, arg: r.arg } : {}),
          }] as [
            string,
            { at: string; text_hash: string; command?: string; arg?: string },
          ],
        ]
        : []
    ),
  );
  // RECEIVE and the lifecycle stop need only the audit and L1: decide them first, so a task-store
  // outage cannot keep them from being issued. Everything after is read lazily, only when neither
  // applies: the gates (task store; a failure skips them), the rule store, the dispatch queue.
  const receiveView = { session, turns, referenced, sessions: owned };
  let action = decideOrchestrator({ receive: receiveView });
  // The day machine outranks the stop (a RUN of the step the machine is at): read after RECEIVE
  // is decided and before any gate / rule / scene / task-store read. A day.json that cannot be
  // read degrades to a WAIT with the reason (never `running`, never a failed `next`).
  let dayState: DayState | undefined;
  let day: DayView | undefined;
  if (action.kind === "WAIT") {
    try {
      dayState = await readDay(dirs.stateDir);
      const beginDeps = {
        stateDir: dirs.stateDir,
        log,
        lock: gateLockFor(ctx, dirs),
        newUuid: ctx.newUuid,
        registry: new SessionRegistry(`${dirs.stateDir}/sessions.json`),
        claudeSessionId: ctx.env("CLAUDE_SESSION_ID"),
        cwd: ctx.cwd?.(),
      };
      let startFailed: string | undefined;
      if (refresh && (dayState.phase === "Off" || dayState.phase === "Paused")) {
        // The model's `start`: the first writing `next` of a NEW orchestrator session while the
        // machine is off (or paused since another day) begins the day start (S1). A session that already acted since the last
        // shutdown began (the one that ran the day end) just gets the ordinary decisions.
        const b = await beginStart(beginDeps, { actionId: null, session });
        // (after a refusal the day state is read again: another session may have won the race
        // and the machine is at S1 now, not at the stale off snapshot)
        if (b.kind === "transient") startFailed = b.why;
        else dayState = await readDay(dirs.stateDir);
      } else if (refresh && dayState.phase === "Running" && !stop) {
        // The orchestrator's own threshold (flag + evidence, src/day/rollover.ts)
        const t = await checkThreshold({
          stateDir: dirs.stateDir,
          log,
          clock: ctx.clock,
          lock: beginDeps.lock,
          newUuid: ctx.newUuid,
          read: ctx.readFile,
        }, session);
        if (t.kind === "rpend_set" || t.kind === "rollover") {
          dayState = await readDay(dirs.stateDir);
        } else if (t.kind === "error") {
          ctx.err(`WARNING: the rollover threshold could not be applied (${t.why})`);
        }
      }
      if (startFailed !== undefined) {
        ctx.err(
          `WARNING: the day start was not begun (${startFailed}); waiting (day_start_failed)`,
        );
        day = { kind: "wait", source: "day:start_failed" };
      } else {
        const hint: ViewHint = dayState.phase === "S8" ? await s8Hint(dirs.stateDir) : {};
        const v = dayView(dayState, hint);
        if (v.kind !== "idle") day = v;
      }
    } catch (e) {
      const m = e instanceof Error ? e.message : String(e);
      day = { kind: "unreadable", reason: m };
      ctx.err(`WARNING: the day state could not be read (${m}); waiting (day_state_unreadable)`);
      if (refresh) {
        try {
          await log.exec({ id: null, session, command: "day_state", ok: false, detail: m });
        } catch { /* recording must not break `next` */ }
      }
    }
    action = decideOrchestrator({ receive: receiveView, lifecycleStop: stop, day });
  }
  let view: DispatchView | undefined;
  let openGates: string[] | null | undefined; // undefined: never read; null: the store failed
  let reviewRefs: string[] = [];
  let found: Awaited<ReturnType<typeof findAsk>>["found"];
  let ruleDown: string | undefined;
  let sceneStep: SceneStep | undefined;
  let sessionList: { id: string; role: string; state: string; stopFailures?: number }[] | undefined;
  const notes: string[] = [];
  if (action.kind === "WAIT" && !day) {
    if (refresh && lockWith) {
      // RECEIVE and the stop are decided: from here `next` WRITES (scene routing, a judge, an ASK),
      // so it serializes with `done` and with another `next` under the gate lock, held until the
      // action it issues is printed. What the log said before the lock is read again.
      try {
        lockWith.hold.release = await gateLockFor(ctx, dirs)();
      } catch (e) {
        const m = e instanceof Error ? e.message : String(e);
        throw new Error(`the gate lock could not be taken (${m}); nothing was written, retry`);
      }
      // A judge whose own judgment already routed its scene (a crash before its close) is closed
      // with the committed answer first: the review it owes outranks any new ladder decision.
      await closeRoutedJudges(log, owned);
      events = await log.events();
      const now = await log.openAction(session);
      if (
        now && now.id !== lockWith.seenOpen &&
        (now.kind === "ASK" || now.kind === "RULE_REVIEW" || isJudgeAction(now))
      ) {
        lockWith.hold.fresh = now;
      }
    }
    // RETIRE: a worker that asked for a rollover is retired before any ladder or dispatch decision
    // (deterministic cleanup), so nothing below routes scenes or asks while one is due. Read only
    // now, after RECEIVE and the stop; a registry that cannot be read means "no retire" (a note).
    if (!isAdoptedAway(events, session)) {
      try {
        sessionList = (await new SessionRegistry(`${dirs.stateDir}/sessions.json`).list()).map((
          r,
        ) => ({
          id: r.id,
          role: r.role,
          state: r.state,
          // failed stops of its retire, from the log: >= 3 and it is stuck (decide() skips it)
          stopFailures: events.filter((e) =>
            e.type === "exec" && !e.ok && e.command === `session retire ${r.id} stop`
          ).length,
        }));
        const stuck = stuckRetires(sessionList);
        if (stuck.length > 0) {
          notes.push(
            `retire stuck: ${stuck.join(", ")} (its stop failed ${RETIRE_STUCK_FAILURES}+ times; ` +
              "not retried here; fix the runtime, then run `baton session retire <id>` by hand)",
          );
        }
      } catch (e) {
        const m = e instanceof Error ? e.message : String(e);
        ctx.err(`WARNING: the session registry could not be read (${m}); no RETIRE is issued`);
        if (refresh) {
          try {
            await log.exec({ id: null, session, command: "retire_scan", ok: false, detail: m });
          } catch { /* recording must not break `next` */ }
        }
      }
    }
    const retireDue = retireTarget(sessionList) !== undefined;
    // Gates closed outside baton are synced here, AFTER RECEIVE and the stop were decided; an
    // outage skips the sync and never fails `next`. A gate was never opened: nothing to read.
    if (dirs.beadsDir && gatesEverOpened(events)) {
      try {
        openGates = await syncGateClosures({
          log,
          gates: gatePortFor(ctx, dirs, session, await gateHumanFor(ctx, dirs)),
          session,
          events,
          actions: await log.actions(),
          write: refresh,
        });
        if (refresh) events = await log.events();
      } catch (e) {
        openGates = null;
        const m = e instanceof Error ? e.message : String(e);
        ctx.err(`WARNING: the gates could not be read (${m}); the sync of closed gates is skipped`);
        if (refresh) {
          try {
            await log.exec({ id: null, session, command: "gate_sync", ok: false, detail: m });
          } catch { /* recording must not break `next` */ }
        }
      }
    }
    const reviews = pendingReview(events).filter((p) => owned.has(p.session));
    reviewRefs = reviews.map((p) => p.ref);
    let firstReview = reviews[0];
    // A pending review blocks every new ladder decision (JUDGE and ASK included): no lookup, no
    // scene routing, no judge, no ASK.
    if (reviews.length === 0 && !retireDue) {
      // JUDGE: route the unrouted scenes (rule / Jev settle them silently; the first that needs
      // an action yields a `WORK judge` or an ASK). A problem here degrades to a WAIT with a
      // reason, never fails `next`.
      sceneStep = await routeScenes({
        log,
        rules: rulesFor(ctx, dirs),
        session,
        owned,
        events,
        actions: await log.actions(),
        newId: ctx.newId,
        getJev: async () => ({
          config: await loadJevConfig(dirs.stateDir),
          port: ctx.makeJevPort?.() ?? unavailableJevPort,
        }),
        write: refresh,
      });
      if (refresh) {
        for (const i of sceneStep.invalid) {
          ctx.err(`WARNING: scene ${i.id} is not valid (${i.why}); it is not routed`);
        }
        events = await log.events();
        // A committed judgment finished in this pass raised its review: it comes first, and no
        // further ladder decision is offered.
        const raised = pendingReview(events).filter((p) => owned.has(p.session));
        if (raised.length > 0) {
          firstReview = raised[0];
          reviewRefs = raised.map((p) => p.ref);
          sceneStep.judge = undefined;
          sceneStep.ask = undefined;
        }
      }
      // Read-only prediction (tick/notify): a committed judgment a writing `next` would finish
      // makes its RULE_REVIEW the next action, so the idle orchestrator is woken for it.
      if (!refresh && sceneStep.recoveringJudge !== undefined && firstReview === undefined) {
        firstReview = {
          ref: `judge:${sceneStep.recoveringJudge}`,
          kind: "judge",
          session,
          since: ctx.clock().toISOString(),
        };
        reviewRefs = [firstReview.ref];
      }
      found = sceneStep.ask;
      ruleDown = sceneStep.unavailable;
      if (!sceneStep.judge && !found && ruleDown === undefined && firstReview === undefined) {
        const f = await findAsk({
          log,
          rules: rulesFor(ctx, dirs),
          session,
          owned,
          events,
          actions: await log.actions(),
          turns: turnInfo,
          write: refresh,
          newId: ctx.newId,
        });
        found = f.found;
        ruleDown = f.unavailable;
      }
      if (ruleDown !== undefined) {
        ctx.err(`WARNING: the rule store could not be read (${ruleDown}); no ASK is issued`);
        if (refresh) {
          try {
            await log.exec({
              id: null,
              session,
              command: "rule_lookup",
              ok: false,
              detail: ruleDown,
            });
          } catch { /* recording must not break `next` */ }
        }
      }
    }
    action = decideOrchestrator({
      receive: receiveView,
      lifecycleStop: stop,
      review: !firstReview
        ? undefined
        : firstReview.kind === "judge"
        ? { judge: firstReview.ref.slice("judge:".length) }
        : { gate: firstReview.ref.slice("gate:".length) },
      judge: sceneStep?.judge
        ? { scene: sceneStep.judge.scene.id, answers: sceneStep.judge.scene.answers }
        : undefined,
      ask: found ? { turn: found.facts.turn } : undefined,
      openGate: openGates?.[0],
      sessions: sessionList,
    });
  }
  // (a session whose work was adopted at a day start is a predecessor: it owns nothing, and the
  // dispatch queue is the adopter's to read, so it is never offered a DISPATCH nor woken for one)
  if (action.kind === "WAIT" && !day && dirs.beadsDir && !isAdoptedAway(events, session)) {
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
        openGate: openGates?.[0],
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
      ...turns.filter((t) => owned.has(t.session) && t.id !== turn.id && !referenced.has(t.id))
        .map((t) => t.id),
    ];
  }
  const input: Record<string, unknown> = {
    session,
    lifecycle_stop: stop ?? null,
    turn: turn?.id ?? null,
    turn_at: turn?.at ?? null,
    human_turns: turns.filter((t) => owned.has(t.session)).length,
  };
  // R14: the machine state (phase, mode, record) is part of the snapshot, so a step change is
  // never an empty wake-up; a STOP carries the record instance it was issued under.
  const dayIn = dayState ? dayInput(dayState) : day ? { phase: "unreadable" } : undefined;
  if (dayIn !== undefined) input.day = dayIn;
  if (action.kind === "STOP") {
    const rec = await readLifecycleRecord(dirs.stateDir);
    if (rec) input.record = rec;
  }
  if (view) input.dispatch = dispatchInput(view);
  // R11(3) groups the DISPATCH actions by the EPIC of their task: `null` = the task has no EPIC
  // (counted nowhere), and no key at all = not recorded (unknown for that action)
  if (action.kind === "DISPATCH" && view) {
    const dispatchTarget = action.target;
    const dispatched = view.queue.find((t) => t.id === dispatchTarget);
    if (dispatched) input.epic = epicOf(dispatched) ?? null;
  }
  const gate = gateInput({ open: openGates, review: reviewRefs, ask: found?.facts.turn ?? null });
  if (gate !== undefined) input.gate = gate;
  if (action.kind === "ASK" && found) input.ask = found.facts;
  // The scenes part of the snapshot (R14): the scenes still unrouted after this pass and the one
  // whose judgment is due. The notify path computes the same shape read-only.
  const judgeDue = action.kind === "WORK" && action.judge ? sceneStep?.judge : undefined;
  if (sceneStep) {
    const sc = sceneInput({
      pending: sceneStep.pending.filter((id) => !sceneStep!.settled.includes(id)),
      judge: judgeDue?.scene.id ?? null,
    });
    if (sc !== undefined) input.scenes = sc;
  }
  let refs2 = refs;
  if (judgeDue) {
    // What the judge is asked, printed from here, and the scene key (R10(b) hasRule reads it).
    input.judge = {
      scene: judgeDue.scene.id,
      kind: judgeDue.scene.kind,
      key: judgeDue.key,
      fields: judgeDue.scene.scene,
      facts: judgeDue.scene.facts,
      answers: judgeDue.scene.answers,
    };
    refs2 = [`key:${judgeDue.key}`];
  }
  if (action.kind === "RULE_REVIEW" && action.judge) {
    const work = (await log.actions()).get(action.target);
    const st = foldScenes(events).states.find((s) => s.scene.id === work?.task);
    input.review = {
      judge: action.target,
      scene: st?.scene.id ?? null,
      answer: work?.result ?? null,
      at: work?.done_at ?? null,
    };
  } else if (action.kind === "RULE_REVIEW") {
    const reviewGate = action.target;
    const closed = events.find((e) => e.type === "gate_closed" && e.gate === reviewGate);
    if (closed && closed.type === "gate_closed") {
      input.review = {
        gate: closed.gate,
        token: closed.token,
        actor: closed.actor,
        source: closed.source,
        at: closed.at,
      };
    }
  }
  // A rule store that cannot be read holds the ASK back: say so instead of an empty WAIT.
  if (
    ruleDown !== undefined && action.kind === "WAIT" &&
    !DISPATCH_WAIT_REASONS.includes(action.source)
  ) {
    action = { kind: "WAIT", source: WAIT_RULE_STORE_UNAVAILABLE, commands: [], accepts: ["none"] };
  }
  const issueId = action.kind === "ASK" ? found?.askId : judgeDue ? judgeDue.id : undefined;
  return { action, input, refs: refs2, view, issueId, notes };
}

const WAIT_RULE_STORE_UNAVAILABLE = "rule_store_unavailable";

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
    readRecord: () => readLifecycleRecord(dirs.stateDir),
    readContext: async (s) =>
      (await readWorkerContext(dirs.stateDir, s, ctx.clock(), ctx.readFile)).context,
    attachEpics: attachEpicsFor(ctx, dirs),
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
    // Read-only: a closed ASK gate with no `gate_closed` event yet makes a review due (the sync
    // itself is `next`'s). A task-store outage means none known, never a failed notify.
    reviewDue: async (s) => {
      if (!dirs.beadsDir) return [];
      const log = logFor(ctx, dirs);
      const events = await log.events();
      if (!gatesEverOpened(events)) return [];
      const logged = new Set<string>();
      for (const e of events) if (e.type === "gate_closed") logged.add(e.gate);
      const actions = await log.actions();
      const owned = adoptedSessions(events, s);
      try {
        return (await gatePortFor(ctx, dirs, s, await gateHumanFor(ctx, dirs)).list())
          .filter((v) =>
            v.beadsStatus === "closed" && /^ASK:.+/.test(v.createdBy) && !logged.has(v.id) &&
            owned.has(actions.get(v.createdBy.slice(4))?.session ?? s)
          )
          .map((v) => v.id);
      } catch {
        return [];
      }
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

/**
 * `baton event-disposed <journal-id> <request|none> --session <name>`: the owner's record of what
 * became of a user's L3 event (a gate answer about building baton, which no baton action follows).
 * R15 stops waiting for it; a named request attributes it for R3; `none` leaves it unmatched there.
 */
/**
 * `baton usage collect --file <reading>`: write `usage.json` from a usage reading (the `--json`
 * output of the skill's `usage_gate.ts`). A reading that cannot be used writes nothing and exits
 * 1: the old `usage.json` goes stale and reads `unknown`, never a guessed figure.
 */
async function cmdUsageCollect(ctx: CliContext, dirs: Dirs, file: string): Promise<number> {
  const read = ctx.readFile ?? ((p: string) => Deno.readTextFile(p));
  let text: string;
  try {
    text = await read(file);
  } catch (e) {
    ctx.err(`baton: usage collect: cannot read ${file}: ${e instanceof Error ? e.message : e}`);
    return 1;
  }
  const got = collectUsage(text, ctx.clock());
  if (!got.ok) {
    ctx.err(`baton: usage collect: ${got.reason}; usage.json not written`);
    return 1;
  }
  await writeUsage(dirs.stateDir, got.usage);
  ctx.out(
    `usage.json: week ${got.usage.week_share}, five-hour ${got.usage.five_hour_share} (observed ${got.usage.observed_at})`,
  );
  return 0;
}

async function cmdEventDisposed(
  ctx: CliContext,
  dirs: Dirs,
  event: string,
  request: string,
  session: string,
): Promise<number> {
  if (!isJournalId(event)) {
    ctx.err(`baton: ${event} is not a journal event id (journal-<seq>)`);
    return 1;
  }
  if (request !== NO_REQUEST && !isRequestId(request)) {
    ctx.err(`baton: ${request} is neither a request id nor \`none\``);
    return 1;
  }
  const log = logFor(ctx, dirs);
  if (l3Dispositions(await log.events()).has(event)) {
    ctx.err(`baton: ${event} already has a disposition`);
    return 1;
  }
  await log.exec({ id: null, session, command: `${L3_DISPOSED} ${event} ${request}`, ok: true });
  ctx.out(`recorded: ${event} disposed (${request})`);
  return 0;
}

/** Mark a pending `other` turn handled by hand (the normal paths: a precedent hit, the ASK). */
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

/**
 * `baton request plan <request> <task>...` (bt-rcq.31): link the tasks that carry a received
 * request out and move it Received -> Planned. Recorded in L1 as an exec event.
 */
async function cmdRequestPlan(
  ctx: CliContext,
  dirs: Dirs,
  request: string,
  tasks: string[],
  session: string,
): Promise<number> {
  const log = logFor(ctx, dirs);
  const store = new RequestStore({
    beadsDir: requireBeadsDir(dirs),
    session,
    clock: ctx.clock,
    runner: ctx.bdRunner,
  });
  const out = await store.plan(request, tasks);
  await log.exec({
    id: null,
    session,
    command: `${REQUEST_PLANNED} ${request} ${tasks.join(" ")}`,
    ok: out.ok,
    ...(out.ok ? {} : { detail: out.reason }),
  });
  if (!out.ok) {
    ctx.err(`baton: ${out.reason}`);
    return 1;
  }
  ctx.out(`request ${request}: ${out.view.state.st}; tasks ${tasks.join(", ")}`);
  return 0;
}

/**
 * `baton request accept|reject|withdraw <request> --by <actor> [--test]` (bt-rcq.31, gate bt-4th
 * = A; withdraw: bt-rcq.52): the decision on a request that awaits acceptance, or the withdrawal
 * of an acceptance (Accepted -> Rejected, counted as a rejection; the accept stays in L1). A real request is decided only by a user actor
 * (`--user-actor`, else `userActors` of dispatch-policy.json); the orchestrator may decide a
 * test-marked request with `--test`, and that is recorded as not the user's decision. A refusal is
 * recorded in L1 too and writes nothing to the request.
 */
async function cmdRequestDecide(
  ctx: CliContext,
  dirs: Dirs,
  op: "accept" | "reject" | "withdraw",
  request: string,
  a: { by: string; test: boolean; session: string; userActors?: string[] },
): Promise<number> {
  const log = logFor(ctx, dirs);
  const store = new RequestStore({
    beadsDir: requireBeadsDir(dirs),
    session: a.session,
    clock: ctx.clock,
    runner: ctx.bdRunner,
  });
  const command = `${REQUEST_DECIDED} ${request} ${op} by=${a.by}${a.test ? " test" : ""}`;
  const record = async (ok: boolean, detail?: string) =>
    await log.exec({ id: null, session: a.session, command, ok, ...(detail ? { detail } : {}) });
  const view = await store.get(request);
  if (!view || !view.valid) {
    await record(false, `${request} is not a valid request`);
    ctx.err(`baton: ${request} is not a valid request`);
    return 1;
  }
  const actors = a.userActors?.length
    ? a.userActors
    : await readPolicyUserActors(dirs.stateDir, ctx.readFile);
  const may = mayDecide({
    criteria: view.state.crit,
    by: a.by,
    userActors: actors,
    test: a.test,
  });
  if (!may.ok) {
    await record(false, may.reason);
    ctx.err(`baton: ${may.reason}`);
    return 1;
  }
  const out = await store.apply(request, op === "withdraw" ? "withdraw_accept" : op);
  await record(
    out.ok,
    out.ok ? (may.test ? "test request: not the user's decision" : undefined) : out.reason,
  );
  if (!out.ok) {
    ctx.err(`baton: ${out.reason}`);
    return 1;
  }
  ctx.out(`request ${request}: ${out.view.state.st} (by ${a.by}${may.test ? ", test" : ""})`);
  return 0;
}

/**
 * The request transitions that follow from the tasks alone (start_work, submit), for one request
 * or for every Planned/Working one. Best effort: a request that cannot be read or written is a
 * WARNING, never a failed `next` or `tick`. Each step is recorded in L1 as an exec event.
 */
async function advanceRequests(
  ctx: CliContext,
  dirs: Dirs,
  session: string,
  log: ActionLog,
  only?: string,
): Promise<void> {
  if (!dirs.beadsDir) return;
  try {
    const store = new RequestStore({
      beadsDir: dirs.beadsDir,
      session,
      clock: ctx.clock,
      runner: ctx.bdRunner,
    });
    const ids = only !== undefined
      ? [only]
      : (await store.list()).filter((r) =>
        r.valid && (r.state.st === "Planned" || r.state.st === "Working")
      ).map((r) => r.id);
    for (const id of ids) {
      // one request that cannot be read or written never stops the others
      try {
        await store.advance(id, async (step) => {
          await log.exec({ id: null, session, command: `${REQUEST_STEP} ${id} ${step}`, ok: true });
        });
      } catch (e) {
        ctx.err(
          `WARNING: request ${id} was not advanced (${e instanceof Error ? e.message : String(e)})`,
        );
      }
    }
  } catch (e) {
    ctx.err(
      `WARNING: request states were not read (${e instanceof Error ? e.message : String(e)})`,
    );
  }
}

const joinNotes = (note: string | undefined, lines: string[]): string | undefined => {
  const all = [...(note ? [note] : []), ...lines];
  return all.length ? all.join("\n") : undefined;
};

const isTurnEndKind = (k: string) => k === "WAIT" || k === "STOP";

/** An orchestrator's `WORK judge`: about a scene, not a task. */
const isJudgeAction = (a: Pick<ActionRecord, "kind" | "detail"> | null | undefined): boolean =>
  !!a && a.kind === "WORK" && a.detail === "judge";
const isJudgeDecision = (a: Action): boolean => a.kind === "WORK" && a.judge === true;
/** An orchestrator's day-step RUN (`baton day <step> --record <id>`). */
const isDayRun = (a: Pick<ActionRecord, "kind" | "commands"> | null | undefined): boolean =>
  !!a && (a.kind === "RUN" || a.kind === "ROLLOVER") && a.commands.length > 0 &&
  a.commands.every((c) => c.startsWith("baton day "));

function detailOf(a: Action): string | undefined {
  if (a.kind === "WAIT") return a.source;
  if (a.kind === "STOP") return a.reason;
  if (a.kind === "WORK" && a.judge) return "judge";
  if (a.kind === "RECEIVE" || a.kind === "ASK") return a.target;
  // The ref `pendingReview` clears by (src/core/review.ts).
  if (a.kind === "RULE_REVIEW") return a.judge ? `judge:${a.target}` : `gate:${a.target}`;
  if (a.kind === "DISPATCH") return a.to;
  // R13 reads the reason of a worker ROLLOVER from the detail; RETIRE names the session
  if (a.kind === "ROLLOVER") return a.reason === undefined ? undefined : String(a.reason);
  if (a.kind === "RETIRE") return a.target;
  return undefined;
}

const shq = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;

/**
 * Printed `baton ...` lines carry the resolved directories (and, for an installed release, the
 * path of its wrapper), so they run as shown.
 */
function withDirs(cmd: string, dirs: Dirs): string {
  if (!cmd.startsWith("baton ")) return cmd;
  const flags = [`--state-dir ${shq(dirs.stateDir)}`];
  if (dirs.beadsDir) flags.push(`--beads-dir ${shq(dirs.beadsDir)}`);
  const line = `${cmd} ${flags.join(" ")}`;
  if (!dirs.batonPath) return line;
  const bin = /^[A-Za-z0-9_.\/-]+$/.test(dirs.batonPath) ? dirs.batonPath : shq(dirs.batonPath);
  return bin + line.slice("baton".length);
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

async function print(
  ctx: CliContext,
  dirs: Dirs,
  rec: ActionRecord,
  reprint: boolean,
  note?: string,
  lifetimeHeld = false,
): Promise<void> {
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
    case "ROLLOVER":
      ctx.out(
        a.role === "worker"
          ? `Rollover (reason ${a.detail}: ${
            a.detail === "2"
              ? "your context is near its compaction threshold"
              : "you hold no open task"
          }). Run exactly this line, report it done, then end your turn (you are retired and the work goes on in a new session):`
          : "Your context threshold was reached and the rollover flag allows a rollover now. Run " +
            "exactly these lines, report, then end your turn (a successor session takes over):",
      );
      for (const c of a.commands) ctx.out(`  ${c}`);
      break;
    case "RETIRE":
      ctx.out(
        `Worker session ${a.detail} asked for a rollover. Run exactly this line, then report:`,
      );
      for (const c of a.commands) ctx.out(`  ${c}`);
      break;
    case "PLAN": {
      const path = `${dirs.stateDir}/plan-${a.id}.json`;
      ctx.out(
        `Epic ${a.task} has no child tasks yet. Plan them: write a JSON file (for example ${path}) ` +
          "in exactly this schema:",
      );
      ctx.out(`  ${PLAN_SCHEMA}`);
      // a half-made plan: only the SAME file finishes it (another plan is refused)
      let partial = false;
      try {
        const rp = recordedPlan(await logFor(ctx, dirs).events(), a.task ?? "");
        partial = rp !== undefined && !rp.done;
      } catch {
        // unreadable: print the ordinary text
      }
      if (partial) {
        ctx.out(
          `A partial plan for ${a.task} already exists (some of its tasks were created). Send the ` +
            "SAME file again to finish it; a different plan is refused.",
        );
      }
      ctx.out(
        "depends_on names only EARLIER children (by index). Never put secrets or local paths in the " +
          "file. baton validates it, lists every problem, and creates the tasks itself: never create " +
          "tasks or close the epic by hand.",
      );
      break;
    }
    case "CLOSE_EPIC":
      ctx.out(
        `Every child of epic ${a.task} is closed, and each one either has its PR read as merged or ` +
          "is recorded as having none (a non-PR ref or the `no-pr` label) (baton computed it). " +
          "Run exactly this line, then report:",
      );
      for (const c of a.commands) ctx.out(`  ${c}`);
      break;
    case "WORK": {
      if (a.detail === "judge") {
        const j = (rec.input as {
          judge?: {
            scene: string;
            kind: string;
            fields: Record<string, unknown>;
            facts: Record<string, string>;
            answers: string[];
          };
        } | null)?.judge;
        ctx.out(
          `Judge scene ${a.task}${
            j ? ` (decision kind ${j.kind})` : ""
          }: no rule and no classifier ` +
            "decided it. Answer from the facts printed here, nothing else.",
        );
        if (j) {
          ctx.out(`Scene: ${JSON.stringify(j.fields)}`);
          for (const [k, v] of Object.entries(j.facts)) {
            ctx.out(`  fact ${k}: ${JSON.stringify(v)}`);
          }
          ctx.out(`Closed answer set: ${j.answers.join(" | ")}`);
        }
        ctx.out(
          "Report exactly one answer of the set. If none of them fits, report none_of_these: the " +
            "user is asked instead. Your answer is reviewed next (RULE_REVIEW).",
        );
        break;
      }
      ctx.out(
        `Do the work of task ${a.task}. When finished, report one of: ${a.accepts.join(" | ")}`,
      );
      ctx.out(`  (blocked:<task> names the task you are waiting for)`);
      // Printed on every WORK: a session that was not created with BEADS_ACTOR would otherwise
      // be recorded by bd under the git user.
      ctx.out(
        `Write to beads under your session name: give --actor ${shq(rec.session)} on every bd ` +
          "command that writes, for example (COMMENT_FILE holds the text):",
      );
      // BEADS_DIR, as baton's own runner selects the store: `--db` is a database path.
      ctx.out(
        `  ${dirs.beadsDir ? `BEADS_DIR=${shq(dirs.beadsDir)} ` : ""}bd comments add ` +
          `${shq(a.task!)} -f COMMENT_FILE --actor ${shq(rec.session)}`,
      );
      break;
    }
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
      ctx.out(
        "  answer:<gate>: the user answered a gate; add --answer <token> (one of that gate's answer " +
          "tokens, e.g. `baton done " + a.id +
          " --result answer:<gate> --answer A`). A reply that " +
          "is not a token is comment:<gate>.",
      );
      ctx.out(
        "  other: the next `baton next` settles it by precedent or issues an ASK (a gate for the user).",
      );
      ctx.out(
        "  pause / resume: the user stops the whole day without ending it (pause: every worker is " +
          "stopped, the trigger and the collector are off; resume brings it back, on the day it was " +
          "paused; when the pause began on an earlier day, a new orchestrator session's first `next` starts the day instead and `resume` is refused). `resume` is accepted only while the day is paused.",
      );
      ctx.out(
        "  handled: a turn you have already handled yourself (a skill command that no token above " +
          "covers, or a question you answered in the chat) needs no gate: report it as `other`, " +
          `then, before the next \`baton next\`, mark it with ` +
          `\`${
            withDirs(`baton other-handled ${a.detail} --session ${rec.session}`, dirs)
          }\` and no ASK is issued.`,
      );
      break;
    }
    case "ASK": {
      const f = (rec.input as { ask?: AskFacts } | null)?.ask;
      const path = `${dirs.stateDir}/ask-${a.id}.json`;
      if (f?.scene) {
        ctx.out(
          `Scene ${f.scene.id} (decision kind ${f.kind}) needs the user: no rule decides it and ` +
            "the ladder may not (or could not) decide it itself. Ask the user through a gate.",
        );
        for (const [k, v] of Object.entries(f.scene.facts)) {
          ctx.out(`  fact ${k}: ${JSON.stringify(v)}`);
        }
        ctx.out(
          `Options map to the scene's answers: ${
            f.options.map((o, i) => `${o} = ${f.scene!.answers[i]}`).join(", ")
          } (effects must follow this order).`,
        );
      } else {
        ctx.out(
          `The human turn ${a.detail}${
            f ? ` (typed at ${f.at})` : ""
          } fits no result token and no ` +
            "rule decides it. Ask the user through a gate.",
        );
      }
      if (f && !f.scene) {
        ctx.out(
          `Facts (never put secrets or local paths in the file): the turn is in your own ` +
            `conversation; decision kind ${f.kind}; turn id ${f.turn}.`,
        );
      }
      ctx.out(
        `Write a JSON file (for example ${path}) with exactly these four parts:`,
      );
      const opts = f?.options ?? ["A", "B"];
      ctx.out(
        '  {"decide": "<what is decided, one line>", "why": "<why now>", ' +
          `"effects": [${opts.map((o) => `"<what option ${o} does>"`).join(", ")}], ` +
          `"recommend": {"option": "${opts.join(" or ")}", "reason": "<one line>"}}`,
      );
      ctx.out(
        `Fixed by baton (leave them out): options ${(f?.options ?? ["A", "B"]).join(", ")}, ` +
          "the decision kind and the precedent key.",
      );
      break;
    }
    case "RULE_REVIEW": {
      const inp = rec.input as {
        review?: {
          token: string;
          actor: string;
          source: string;
          judge?: string;
          scene?: string;
          answer?: string;
        };
      } | null;
      const r = inp?.review;
      if (a.detail?.startsWith("judge:")) {
        ctx.out(
          `Your judgment of scene ${r?.scene ?? "?"} was recorded${
            r?.answer ? ` (${r.answer})` : ""
          }. Decide whether it becomes a rule, so the same scene needs no judgment next time. ` +
            "A rule's outcome must be one of the scene's answers.",
        );
      } else {
        ctx.out(
          `Gate ${a.task} was answered${
            r
              ? ` (${r.token} by ${r.actor}${
                r.source === "external" ? ", closed outside baton" : ""
              })`
              : ""
          }. Decide whether that answer becomes a rule, so the same scene needs no gate next time.`,
        );
      }
      ctx.out(
        "  rule: write a JSON file (for example " + `${dirs.stateDir}/review-${a.id}.json` +
          ") with",
      );
      ctx.out(
        '    {"condition": "<when it applies>", "scope": "<where it holds>", ' +
          '"exceptions": "<when it does not, or none>", "outcome": "<what is decided>", ' +
          '"reason": "<why>"}',
      );
      ctx.out('  no_rule: optionally a file {"reason": "<why not>"}');
      break;
    }
    case "WAIT":
      if ((a.detail ?? "").startsWith("no_pr:")) {
        // nothing will wake the owner for this one: it is the owner's own record that is missing
        const child = (a.detail ?? "").slice("no_pr:".length);
        ctx.out(
          `Epic cannot be closed yet: ${child} is closed but records no PR (no external_ref) and is ` +
            "not marked `no-pr`, so baton has no PR to check. If it has a PR, set the child's " +
            `external_ref to the PR URL; if it had none, run \`bd label add ${child} no-pr\`. ` +
            "Then run `baton next` again. Do not close the epic by hand.",
        );
        break;
      }
      if (lifetimeHeld) {
        // Another reason can clear and wake the orchestrator; a lifetime limit never does.
        ctx.out(
          `Dispatch is held back: ${a.detail}. ` +
            (a.detail === WAIT_EPIC_LIMIT
              ? "Do not expect a wake-up"
              : "You may be woken when that changes, but no wake-up will come") +
            " for the EPICs over their lifetime limit named above: judge what to do about them, " +
            "then end your turn.",
        );
        break;
      }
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
    : a.kind === "ASK"
    ? withDirs(
      `baton done ${a.id} --result filled --file ${shq(`${dirs.stateDir}/ask-${a.id}.json`)}`,
      dirs,
    )
    : a.kind === "RULE_REVIEW"
    ? withDirs(
      `baton done ${a.id} --result rule --file ${shq(`${dirs.stateDir}/review-${a.id}.json`)}`,
      dirs,
    )
    : a.kind === "PLAN"
    ? withDirs(
      `baton done ${a.id} --result filled --file ${shq(`${dirs.stateDir}/plan-${a.id}.json`)}`,
      dirs,
    )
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
  inline: { criteria?: string; due?: string; answer?: string; recheck?: string } = {},
): Promise<number> {
  const log = logFor(ctx, dirs);
  const recheck = inline.recheck?.trim();
  if (inline.recheck !== undefined && !recheck) {
    ctx.err("baton: --recheck needs the text of what to watch");
    return 2;
  }
  const a = (await log.actions()).get(id);
  if (!a) {
    ctx.err(`baton: unknown action id ${id}`);
    return 1;
  }
  if (a.done_at) {
    if (
      a.result === result || (a.kind === "ASK" && a.result === PRECEDENT_HIT && result === "filled")
    ) {
      ctx.out(`already recorded: ${id} = ${a.result}`);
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

  if (a.kind === "ASK" && result === PRECEDENT_HIT) {
    ctx.err(
      `baton: ${PRECEDENT_HIT} is recorded by baton when a rule settles the turn; ` +
        "report the ASK with --result filled --file <json>",
    );
    return 1;
  }
  const takesFile = a.kind === "RECEIVE" || a.kind === "ASK" || a.kind === "RULE_REVIEW" ||
    a.kind === "PLAN";
  if (
    (file !== undefined && !takesFile) ||
    ((inline.criteria !== undefined || inline.due !== undefined || inline.answer !== undefined) &&
      a.kind !== "RECEIVE")
  ) {
    ctx.err(
      "baton: --file is for RECEIVE new_request, ASK, RULE_REVIEW and PLAN; " +
        "--criteria/--due/--answer are only for RECEIVE",
    );
    return 2;
  }
  if (recheck !== undefined && (a.kind !== "WORK" || result !== "done")) {
    ctx.err("baton: --recheck is only for a WORK action reported done");
    return 2;
  }
  let notifyOrchestratorsToo = false;
  if (a.kind === "PLAN") {
    // The child list: validated, then created by baton (src/epic/plan.ts). A refusal lists every
    // problem and the action stays open; an epic that is no longer yours / already planned closes it.
    const out = await handlePlanDone(
      {
        log,
        lock: gateLockFor(ctx, dirs),
        dispatchLock: dispatchLockFor(ctx, dirs),
        store: storeFor(ctx, dirs, a.session),
        readFile: ctx.readFile ?? ((p) => Deno.readTextFile(p)),
        readStop: () => readLifecycleStop(dirs.stateDir),
      },
      a,
      file,
    );
    if (!out.ok) {
      if (out.supersede) {
        await log.done(id, "superseded");
        ctx.err(`baton: ${out.error}; the action is closed as superseded`);
        return 1;
      }
      ctx.err(`baton: refused: ${out.error}; the action stays open`);
      return 1;
    }
    for (const m of out.messages) ctx.out(m);
    notifyOrchestratorsToo = true;
  }
  if (a.kind === "CLOSE_EPIC" && result === "ok") {
    // `ok` is only the report of the close line: the epic must be closed now
    const t = await storeFor(ctx, dirs, a.session).getTask(a.task ?? "");
    if (!t || t.state.status !== "Closed") {
      ctx.err(
        `baton: refused: epic ${a.task} is not closed; run the printed close line first; ` +
          "the action stays open",
      );
      return 1;
    }
  }
  if (a.kind === "ASK" || a.kind === "RULE_REVIEW") {
    const readFile = ctx.readFile ?? ((p: string) => Deno.readTextFile(p));
    // A judgment's review has no gate task: it needs no task store at all.
    const gates = a.kind === "RULE_REVIEW" && a.detail?.startsWith("judge:")
      ? NO_GATES
      : gatePortFor(ctx, dirs, a.session, await gateHumanFor(ctx, dirs));
    const out: FlowOutcome = a.kind === "ASK"
      ? await handleAskDone(
        { log, gates, rules: rulesFor(ctx, dirs), readFile, lock: gateLockFor(ctx, dirs) },
        a,
        file,
      )
      : await handleRuleReviewDone(
        { log, gates, rules: rulesFor(ctx, dirs), readFile, lock: gateLockFor(ctx, dirs) },
        a,
        result,
        file,
      );
    if (!out.ok) {
      if (out.supersede) {
        await log.done(id, "superseded");
        ctx.err(`baton: ${out.error}; the action is closed as superseded`);
        return 1;
      }
      ctx.err(`baton: refused: ${out.error}; the action stays open`);
      return 1;
    }
    for (const m of out.messages) ctx.out(m);
    if (out.closeAs) {
      // The handler closed the action under the gate lock (a rule settled the turn).
      ctx.out(`recorded: ${id} = ${out.closeAs}`);
      return 0;
    }
  }
  if (a.kind === "RECEIVE") {
    const human = await gateHumanFor(ctx, dirs);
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
        gates: (session) => gatePortFor(ctx, dirs, session, human),
        lock: gateLockFor(ctx, dirs),
        newUuid: ctx.newUuid,
        registry: new SessionRegistry(`${dirs.stateDir}/sessions.json`),
        claudeSessionId: ctx.env("CLAUDE_SESSION_ID"),
        cwd: ctx.cwd?.(),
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
  if (isJudgeAction(a)) {
    // The LLM step of the ladder: the answer is about a scene, not a task (src/request/judge.ts).
    const out = await handleJudgeDone(
      { log, rules: rulesFor(ctx, dirs), lock: gateLockFor(ctx, dirs) },
      a,
      result,
    );
    if (!out.ok) {
      if (out.supersede) {
        await log.done(id, "superseded");
        ctx.err(`baton: ${out.error}; the action is closed as superseded`);
        return 1;
      }
      ctx.err(`baton: refused: ${out.error}; the action stays open`);
      return 1;
    }
    for (const m of out.messages) ctx.out(m);
    ctx.out(`recorded: ${id} = ${out.closeAs ?? result}`);
    return 0;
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
    // An EPIC is closed only by CLOSE_EPIC's computed precondition, never by an agent's report
    // (R11(2)): refuse and print the route.
    if (result === "done" && cur?.type === "epic" && cur.state.status !== "Closed") {
      ctx.err(
        `baton: refused: ${task} is an epic; it is closed only by a CLOSE_EPIC action ` +
          "(baton issues it when every child is closed and every child PR is merged); " +
          "the action stays open",
      );
      return 1;
    }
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
          params: { actor: "AgentA", holder_gone: false, recheck: recheck !== undefined },
        })
        : await store.apply(task, { name: "block", params: { actor: "AgentA" } }, { blocker });
      if (!out.ok) {
        const hint = out.reason.includes("needs a recheck")
          ? `; report it with --recheck "<what to watch>"`
          : "";
        ctx.err(`baton: refused: ${out.reason}${hint}; the action stays open`);
        return 1;
      }
    }
    await log.exec({
      id,
      session: a.session,
      command: result === "done" ? `close ${task}` : `block ${task} by ${blocker}`,
      ok: true,
      detail: already
        ? "recovered: the store already reflected the result" +
          (recheck !== undefined ? `; recheck: ${recheck}` : "")
        : recheck !== undefined
        ? `recheck: ${recheck}`
        : undefined,
    });
    // A close or block changes what the orchestrator (and an EPIC owner) sees. A recovery
    // re-log applied nothing, so it notifies nothing.
    if (!already) notifyTask = task;
  }
  // A WORK has no command of its own, so its `started` line is inferred from the first L2 event
  // after the issue (spec §3.1). `tick` may not have seen it yet when the worker reports; write the
  // line before `done` so the log keeps issued < started < done (bt-rcq.55 L1).
  if (a.kind === "WORK" && !a.started_at) {
    try {
      const rec = (await new SessionRegistry(`${dirs.stateDir}/sessions.json`).list())
        .find((r) => r.id === a.session);
      const s = rec
        ? await firstActivityAfter(transcriptPathFor(rec, claudeDir(ctx, undefined)), a.issued_at)
        : null;
      if (s && Date.parse(s) <= ctx.clock().getTime()) await log.started(id, s);
    } catch { /* best effort: the next tick records what it can; reporting must not fail */ }
  }
  // RUN: the command already applied itself (`baton task ...`); WAIT/STOP: nothing to apply.
  await log.done(id, result, "agent");
  ctx.out(`recorded: ${id} = ${result}`);
  // the epic's close changes what the orchestrators and the epic's ancestors see, like a task close
  if (a.kind === "CLOSE_EPIC" && result === "ok" && a.task) notifyTask = a.task;
  if (notifyTask) await notifyAfterWrite(ctx, dirs, notifyTask, a.session);
  if (notifyOrchestratorsToo) await notifyOrchestratorsAfterWrite(ctx, dirs);
  return 0;
}

// ---- task start | unblock | take -------------------------------------------

/**
 * Why `session` may not take `taskId` as one of its own EPIC's children (bt-rcq.42), or undefined.
 * The owner takes a child its PLAN created while it holds nothing but EPICs of that child's chain:
 * the same eligibility the orchestrator's dispatch checks (open, unassigned, planned, no open
 * blocker, in scope), without a DISPATCH.
 */
async function takeRefusal(
  store: TaskStore,
  stateDir: string,
  read: (p: string) => Promise<string>,
  taskId: string,
): Promise<{ refusal?: string; unblock?: boolean }> {
  const info = await readDispatchTask(store, taskId);
  if (!info) return { refusal: `task ${taskId} not found` };
  // An unassigned Blocked child with its blockers closed is what a reason-2 retire leaves: like
  // `baton dispatch`, the take unblocks it first (`ineligibleReason` refuses one still blocked).
  if (info.status !== "Open" && info.status !== "Blocked") {
    return { refusal: `${taskId} is ${info.status}, not Open` };
  }
  const scope = (await readPolicy(stateDir, read)).scopeLabel;
  const why = ineligibleReason(info, scope);
  if (why) return { refusal: `${taskId} is not an unassigned open task of the queue (${why})` };
  const held = await store.listSessionTasks();
  if (!held.some((h) => info.chain.some((a) => a.id === h.id))) {
    return { refusal: `${taskId} is not a child of an EPIC you hold` };
  }
  if (!ownerMayTake(info, held)) {
    return {
      refusal: `${taskId} is not a child its PLAN created, or you hold a task besides the EPIC`,
    };
  }
  return { unblock: info.status === "Blocked" };
}

async function cmdTask(
  ctx: CliContext,
  dirs: Dirs,
  op: "start" | "unblock" | "take",
  taskId: string,
  session: string,
): Promise<number> {
  const log = logFor(ctx, dirs);
  const store = storeFor(ctx, dirs, session);
  const command = `baton task ${op} ${taskId} --session ${session}`;
  const open = await log.openAction(session);
  const underAction = open && open.kind === "RUN" && open.commands.includes(command) ? open : null;

  let out: Awaited<ReturnType<typeof store.apply>>;
  if (op === "take") {
    // The owner's own `next` printed this line; the handoff is the orchestrator's model step
    // (`Orch` hands the child to a worker), delegated to the EPIC owner for the children its PLAN
    // made, so it is not an orchestrator dispatch and is not counted against the EPIC (R11 (3)).
    const read = ctx.readFile ?? ((p: string) => Deno.readTextFile(p));
    // The check "the owner holds only its EPIC" and the handoff are one step under the dispatch
    // lock (the same lock `baton dispatch` holds), or two takes, or a take and a manual dispatch,
    // could both see an empty hand and give the owner two children.
    let release: (() => Promise<void>) | undefined;
    let lockError: string | undefined;
    try {
      release = await dispatchLockFor(ctx, dirs)();
    } catch (e) {
      lockError = e instanceof Error ? e.message : String(e);
    }
    if (!release) {
      out = {
        ok: false,
        reason: `the dispatch lock could not be taken (${lockError}); nothing written`,
      };
    } else {
      try {
        let check: { refusal?: string; unblock?: boolean };
        try {
          check = await takeRefusal(store, dirs.stateDir, read, taskId);
        } catch (e) {
          check = {
            refusal: `could not check ${taskId}: ${e instanceof Error ? e.message : String(e)}`,
          };
        }
        if (check.refusal) out = { ok: false, reason: check.refusal };
        else {
          const un = check.unblock
            ? await store.apply(taskId, { name: "unblock", params: { actor: "Orch" } })
            : undefined;
          out = un && !un.ok
            ? { ok: false, reason: `unblock before the take was refused: ${un.reason}` }
            : await store.apply(taskId, {
              name: "handoff",
              params: { actor: "Orch", to: "AgentA" },
            });
        }
      } finally {
        await release();
      }
    }
  } else {
    out = await store.apply(
      taskId,
      op === "start"
        ? { name: "start", params: { actor: "AgentA" } }
        : { name: "unblock", params: { actor: "AgentA" } },
    );
  }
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
  const log = logFor(ctx, dirs);
  const registry = new SessionRegistry(`${dirs.stateDir}/sessions.json`);
  // The open DISPATCH action this call executes, if any: it is marked started like a RUN. The
  // line is written first: a call that then fails or throws still began, and the orchestrator's
  // `done failed` must not be the only record of it (bt-rcq.55 L1).
  let under: { id: string; started: boolean } | undefined;
  for (const a of (await log.actions()).values()) {
    if (a.kind === "DISPATCH" && !a.done_at && a.task === task && a.detail === to) {
      under = { id: a.id, started: !!a.started_at };
    }
  }
  if (under && !under.started) {
    await log.started(under.id);
    under.started = true;
  }
  const beadsDir = requireBeadsDir(dirs);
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
  for (const l of res.out) ctx.out(l);
  for (const l of res.err) ctx.err(l);
  return res.code;
}

// ---- worker rollover | session retire ---------------------------------------------

/** `baton worker rollover --session S --reason N` (src/session/worker_rollover.ts). */
async function cmdWorkerRollover(
  ctx: CliContext,
  dirs: Dirs,
  session: string,
  reason: 1 | 2,
): Promise<number> {
  const log = logFor(ctx, dirs);
  const printed = `baton worker rollover --session ${session} --reason ${reason}`;
  const under = await log.openAction(session);
  const underAction = under && under.kind === "ROLLOVER" && under.commands.includes(printed)
    ? under
    : undefined;
  const store = storeFor(ctx, dirs, session);
  const res = await runWorkerRollover(
    {
      log,
      registry: new SessionRegistry(`${dirs.stateDir}/sessions.json`),
      lock: gateLockFor(ctx, dirs),
      dispatchLock: dispatchLockFor(ctx, dirs),
      // with the EPIC facts: an EPIC with a PLAN or CLOSE_EPIC due is a CAN action, never rolled over
      tasks: async () => await attachEpicsFor(ctx, dirs)(session, await store.listSessionTasks()),
      readStop: () => readLifecycleStop(dirs.stateDir),
      readContext: () => readWorkerContext(dirs.stateDir, session, ctx.clock(), ctx.readFile),
      underActionId: underAction?.id,
    },
    session,
    reason,
  );
  if (underAction && !underAction.started_at) await log.started(underAction.id);
  for (const l of res.out) ctx.out(l);
  for (const l of res.err) ctx.err(l);
  // The orchestrator's decision changed (a RETIRE is due): wake it, best effort.
  if (res.wrote) await notifyOrchestratorsAfterWrite(ctx, dirs);
  return res.code;
}

/** `baton epic close <epic> --session S` (src/epic/close.ts): the line a CLOSE_EPIC action prints. */
async function cmdEpicClose(
  ctx: CliContext,
  dirs: Dirs,
  epic: string,
  session: string,
): Promise<number> {
  const log = logFor(ctx, dirs);
  const under = await log.openAction(session);
  const underAction = under && under.kind === "CLOSE_EPIC" && under.task === epic
    ? under
    : undefined;
  const res = await runEpicClose(
    {
      log,
      lock: gateLockFor(ctx, dirs),
      dispatchLock: dispatchLockFor(ctx, dirs),
      store: storeFor(ctx, dirs, session),
      pr: ctx.makePrPort?.(),
      prDeadlineMs: ctx.prDeadlineMs,
      readStop: () => readLifecycleStop(dirs.stateDir),
      underActionId: underAction?.id,
    },
    epic,
    session,
  );
  if (underAction && !underAction.started_at) await log.started(underAction.id);
  for (const l of res.out) ctx.out(l);
  for (const l of res.err) ctx.err(l);
  return res.code;
}

/** `baton session retire <id>` (src/session/retire.ts). */
async function cmdSessionRetire(ctx: CliContext, dirs: Dirs, id: string): Promise<number> {
  const log = logFor(ctx, dirs);
  const printed = `baton session retire ${id}`;
  let under: ActionRecord | undefined;
  for (const a of (await log.actions()).values()) {
    if (a.kind === "RETIRE" && !a.done_at && a.commands.includes(printed)) under = a;
  }
  const res = await runRetire({
    stateDir: dirs.stateDir,
    log,
    registry: new SessionRegistry(`${dirs.stateDir}/sessions.json`),
    lock: gateLockFor(ctx, dirs),
    dispatchLock: dispatchLockFor(ctx, dirs),
    tasks: (s) => storeFor(ctx, dirs, s).listSessionTasks(),
    // the same orchestrator `release` as S8 (day/consume.ts), guarded on the retiring holder
    release: async (task, holder) => {
      const out = await storeFor(ctx, dirs, "baton").apply(
        task,
        { name: "release", params: { actor: "Orch", holder_gone: true } },
        { expectAssignee: holder },
      );
      if (!out.ok) throw new Error(out.reason);
    },
    runtime: runtimeFor(ctx, dirs),
    runHook: ctx.runRetroHook,
    read: ctx.readFile,
    under: under ? { id: under.id, session: under.session } : undefined,
  }, id);
  if (under && !under.started_at) await log.started(under.id);
  for (const l of res.out) ctx.out(l);
  for (const l of res.err) ctx.err(l);
  return res.code;
}

/** After a write that changes what the orchestrators pull: notify them (best effort). */
async function notifyOrchestratorsAfterWrite(ctx: CliContext, dirs: Dirs): Promise<void> {
  if (!dirs.beadsDir) return;
  const runtime = runtimeFor(ctx, dirs);
  if (!runtime) return;
  try {
    await notifyOrchestrators(affectedDeps(ctx, dirs, undefined, runtime));
  } catch { /* the write already happened; a notify never fails it */ }
}

if (import.meta.main) {
  Deno.exit(await run(Deno.args, realContext()));
}
