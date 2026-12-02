// `baton worker rollover --session S --reason N` (spec 3.2 / 3.3): the line a worker's ROLLOVER
// action prints. It re-verifies the premise at run time, then under the ONE gate lock writes L6
// `rollover_requested` and an L1 exec. The worker never retires itself: the orchestrator's RETIRE
// (src/session/retire.ts) does.

import { decide, type TaskView } from "../core/decide.ts";
import type { StopReason } from "../core/actions.ts";
import type { ActionLog, LogEvent } from "../log/actions.ts";
import type { SessionRegistry } from "../log/sessions.ts";
import type { GateLock } from "../request/gate_flow.ts";
import type { WorkerContextReading } from "../day/worker_context.ts";

export interface WorkerRolloverDeps {
  log: ActionLog;
  registry: SessionRegistry;
  lock: GateLock;
  /** The dispatch lock (`locks/dispatch.lock`), taken BEFORE the gate lock. */
  dispatchLock: GateLock;
  /** The session's own tasks, as the store reads them. */
  tasks(): Promise<TaskView[]>;
  readStop(): Promise<StopReason | undefined>;
  readContext(): Promise<WorkerContextReading>;
  /** The open ROLLOVER action this call executes (marked by the caller; its id goes on the exec). */
  underActionId?: string;
}

export interface CommandResult {
  code: number;
  out: string[];
  err: string[];
  /** True when this call wrote something (the caller notifies only then). */
  wrote: boolean;
}

export const rolloverCommand = (session: string, reason: number) =>
  `worker rollover ${session} reason ${reason}`;

export const rolloverCancelCommand = (session: string) => `worker rollover ${session} cancelled`;

/**
 * The reason the L1 records for the session's rollover request, if one stands. A `cancelled` exec
 * (a request voided, or a retire that put the worker back to work) clears what came before it.
 */
export function recordedRolloverReason(events: LogEvent[], session: string): 1 | 2 | undefined {
  const prefix = `worker rollover ${session} reason `;
  const cancel = rolloverCancelCommand(session);
  let found: 1 | 2 | undefined;
  for (const e of events) {
    if (e.type === "exec" && e.ok && e.command === cancel) found = undefined;
    if (e.type === "exec" && e.ok && e.command.startsWith(prefix)) {
      const r = e.command.slice(prefix.length);
      if (r === "1") found = 1;
      else if (r === "2") found = 2;
    }
  }
  return found;
}

const refuse = (why: string): CommandResult => ({
  code: 1,
  out: [],
  err: [`baton: refused: ${why}; nothing was written`],
  wrote: false,
});

export async function runWorkerRollover(
  deps: WorkerRolloverDeps,
  session: string,
  reason: 1 | 2,
): Promise<CommandResult> {
  // Lock order, everywhere: the dispatch lock first, then the gate lock. A dispatch that put a task
  // on this worker finished before the task is read here, and none starts while L6 says
  // rollover_requested (dispatch refuses such a worker), so a task is never assigned to a worker
  // that is on its way out.
  let releaseDispatch: (() => Promise<void>) | undefined;
  let release: (() => Promise<void>) | undefined;
  try {
    try {
      releaseDispatch = await deps.dispatchLock();
    } catch (e) {
      return refuse(
        `the dispatch lock could not be taken (${e instanceof Error ? e.message : String(e)})`,
      );
    }
    try {
      release = await deps.lock();
    } catch (e) {
      return refuse(
        `the gate lock could not be taken (${e instanceof Error ? e.message : String(e)})`,
      );
    }
    const rec = await deps.registry.get(session);
    if (!rec) return refuse(`no session ${session} is registered`);
    if (rec.role !== "worker") return refuse(`${session} is not a worker session`);
    if (rec.state === "retiring" || rec.state === "retired" || rec.state === "stopped") {
      return refuse(`worker session ${session} is ${rec.state}`);
    }
    // The recorded intent (the L1 exec is written FIRST, then L6): another reason is refused
    // whatever the L6 state says, naming the recorded one.
    let recorded = recordedRolloverReason(await deps.log.events(), session);
    const exec = (detail: string, command = rolloverCommand(session, reason)) =>
      deps.log.exec({
        id: deps.underActionId ?? null,
        session,
        command,
        ok: true,
        detail,
      });
    if (recorded !== undefined && recorded !== reason) {
      // A dangling intent (L6 never reached rollover_requested, e.g. the L6 write failed) of the
      // OTHER reason is revalidated: while its own premise still holds it is refused naming it; once
      // it no longer holds it is voided so the new reason can be requested. A session that really is
      // rollover_requested keeps the refusal.
      let standing = rec.state === "rollover_requested";
      if (!standing) {
        let tasks: TaskView[];
        try {
          tasks = await deps.tasks();
        } catch (e) {
          return refuse(`the tasks of ${session} could not be read (${msg(e)})`);
        }
        const reading = await deps.readContext();
        const now = decide("worker", { session, tasks, context: reading.context });
        const open = tasks.filter((t) => t.state.status !== "Closed").length;
        standing = !(await deps.readStop()) && now.kind === "ROLLOVER" &&
          (recorded === 1 ? open === 0 : reading.context === "near");
      }
      if (standing) {
        return refuse(`a rollover was already requested for ${session} with reason ${recorded}`);
      }
      await exec(
        `the recorded request (reason ${recorded}) is void: its premise no longer holds`,
        rolloverCancelCommand(session),
      );
      recorded = undefined;
    }
    if (rec.state === "rollover_requested") {
      // Idempotent: the same reason again writes nothing new; an intent record lost (an old write
      // order) is filled in.
      if (recorded === undefined) {
        await exec(`reason ${reason}: the L1 record of an earlier request was missing`);
        return {
          code: 0,
          out: [`ok: ${session} had requested a rollover; the record was completed`],
          err: [],
          wrote: true,
        };
      }
      return {
        code: 0,
        out: [`ok: ${session} already requested a rollover (reason ${reason})`],
        err: [],
        wrote: false,
      };
    }
    // The premise, recomputed from the decide() inputs (never the printed action's word). A rerun
    // that completes a recorded intent (a crash between the exec and L6) checks it again too.
    const dangling = recorded !== undefined;
    const refuseCancelling = async (why: string): Promise<CommandResult> => {
      if (dangling) {
        // the intent no longer stands: record that, or it would block a later request
        await exec(`the recorded request is void: ${why}`, rolloverCancelCommand(session));
      }
      return refuse(why);
    };
    if (await deps.readStop()) {
      return await refuseCancelling("a lifecycle stop is active (it outranks a rollover)");
    }
    let tasks: TaskView[];
    try {
      tasks = await deps.tasks();
    } catch (e) {
      return refuse(`the tasks of ${session} could not be read (${msg(e)})`);
    }
    const reading = await deps.readContext();
    const now = decide("worker", { session, tasks, context: reading.context });
    if (now.kind !== "ROLLOVER") {
      return await refuseCancelling(`the premise no longer holds: decide() is now ${now.kind}`);
    }
    const open = tasks.filter((t) => t.state.status !== "Closed").length;
    if (reason === 1 && open !== 0) {
      return await refuseCancelling(`reason 1 needs no open task, but ${session} holds ${open}`);
    }
    if (reason === 2 && reading.context !== "near") {
      return await refuseCancelling(
        `reason 2 needs fresh evidence that the context is near (${reading.why})`,
      );
    }
    // Intent first (L1), then L6: a crash between the two is completed by a rerun.
    if (!dangling) {
      await exec(
        reason === 1
          ? "reason 1: nothing held (no open task)"
          : `reason 2: context near (${reading.why})`,
      );
    }
    await deps.registry.upsert({ ...rec, state: "rollover_requested" });
    return {
      code: 0,
      out: [
        `ok: rollover requested for ${session} (reason ${reason}); the orchestrator retires it. ` +
        "Report this line done, then end your turn.",
      ],
      err: [],
      wrote: true,
    };
  } catch (e) {
    return {
      code: 1,
      out: [],
      err: [`baton: worker rollover failed: ${msg(e)}`],
      wrote: false,
    };
  } finally {
    await release?.().catch(() => {});
    await releaseDispatch?.().catch(() => {});
  }
}

const msg = (e: unknown) => e instanceof Error ? e.message : String(e);
