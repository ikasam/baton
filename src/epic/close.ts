// `baton epic close <epic> --session S` (spec §3.3 CLOSE_EPIC): the one way an EPIC is closed. It
// re-verifies the precondition at run time (children and PR states are read again), under the gate
// lock, then closes the epic through the task model (the same `close` that `done` applies). The
// owner never judges completion: an EPIC reported done as WORK is refused (src/cli/main.ts).
//
// Partial failure: the intent is recorded first, then the close, then the outcome; a rerun finishes
// from what is recorded and writes nothing twice.

import type { StopReason } from "../core/actions.ts";
import type { ActionLog, LogEvent } from "../log/actions.ts";
import type { GateLock } from "../request/gate_flow.ts";
import type { TaskStore } from "../store/port.ts";
import { closeDoneCommand, closeIntentCommand, type PrPort, readEpicFacts } from "./facts.ts";
import { type EpicVerdict, epicVerdict } from "./model.ts";

export interface EpicCloseDeps {
  log: ActionLog;
  /** The gate lock; taken after `dispatchLock`. */
  lock: GateLock;
  /** The dispatch lock, taken first (the order everywhere), released last. */
  dispatchLock: GateLock;
  /** Overall deadline of the PR reads in ms (default 20 s; tests shorten it). */
  prDeadlineMs?: number;
  /** The store of the closing session (AgentA). */
  store: TaskStore;
  pr?: PrPort;
  readStop(): Promise<StopReason | undefined>;
  /** The open CLOSE_EPIC action this call executes (marked by the caller; its id goes on the execs). */
  underActionId?: string;
}

export interface EpicCloseResult {
  code: number;
  out: string[];
  err: string[];
  /** True when this call wrote something (the caller notifies only then). */
  wrote: boolean;
}

const refuse = (why: string): EpicCloseResult => ({
  code: 1,
  out: [],
  err: [`baton: refused: ${why}; nothing was written`],
  wrote: false,
});
const msg = (e: unknown) => e instanceof Error ? e.message : String(e);
const notReady = (epic: string, v: EpicVerdict) =>
  v.kind === "plan"
    ? `${epic} has no children yet, or its plan is unfinished`
    : `the close precondition does not hold (${v.kind === "wait" ? v.source : v.kind})`;

const execOk = (events: LogEvent[], command: string) =>
  events.some((e) => e.type === "exec" && e.ok && e.command === command);

export async function runEpicClose(
  deps: EpicCloseDeps,
  epic: string,
  session: string,
): Promise<EpicCloseResult> {
  let releaseDispatch: (() => Promise<void>) | undefined;
  let release: (() => Promise<void>) | undefined;
  try {
    // The slow part first, outside every lock: when the epic is plainly not ready to close (an open
    // child, an open or unreadable PR), refuse now without holding a lock for the `gh` calls. The
    // answer is only used to refuse; the close itself is decided by the re-read under the locks.
    const early = await deps.store.getTask(epic);
    if (
      early && early.type === "epic" && early.state.status === "InProgress" &&
      early.state.assignee === "AgentA"
    ) {
      const pre = epicVerdict(
        epic,
        await readEpicFacts(
          {
            store: deps.store,
            pr: deps.pr,
            events: () => deps.log.events(),
            prDeadlineMs: deps.prDeadlineMs,
          },
          epic,
        ),
      );
      if (pre.kind !== "close") return refuse(notReady(epic, pre));
    }
    // Lock order, everywhere: the dispatch lock first, then the gate lock. A dependent child of
    // this epic cannot be dispatched while its close is being decided.
    try {
      releaseDispatch = await deps.dispatchLock();
    } catch (e) {
      return refuse(`the dispatch lock could not be taken (${msg(e)})`);
    }
    try {
      release = await deps.lock();
    } catch (e) {
      return refuse(`the gate lock could not be taken (${msg(e)})`);
    }
    const exec = (command: string, detail?: string, ok = true) =>
      deps.log.exec({ id: deps.underActionId ?? null, session, command, ok, detail });
    const task = await deps.store.getTask(epic);
    if (!task) return refuse(`${epic} was not found`);
    if (task.type !== "epic") return refuse(`${epic} is not an epic`);
    const events = await deps.log.events();
    const intent = execOk(events, closeIntentCommand(epic));
    if (task.state.status === "Closed") {
      // closed by an earlier run of this command: complete its record, or confirm it
      if (!intent) return refuse(`${epic} was closed, but not by a CLOSE_EPIC action`);
      if (execOk(events, closeDoneCommand(epic))) {
        return { code: 0, out: [`ok: ${epic} is already closed`], err: [], wrote: false };
      }
      await exec(closeDoneCommand(epic), "recovered: the epic was already closed");
      return { code: 0, out: [`ok: ${epic} is closed`], err: [], wrote: true };
    }
    if (task.state.assignee !== "AgentA") return refuse(`${epic} is not held by ${session}`);
    if (task.state.status !== "InProgress") {
      return refuse(`${epic} is ${task.state.status}, not in progress`);
    }
    if (task.openBlockers.length > 0 || task.state.open_blocker) {
      return refuse(`${epic} has an open blocker`);
    }
    if (await deps.readStop()) {
      return refuse("a lifecycle stop is active (it outranks a close)");
    }
    // The precondition, computed again: every child closed, every child PR merged.
    // (the same parallel reader with its deadline; the recheck is a real read, not the early one)
    const facts = await readEpicFacts(
      { store: deps.store, pr: deps.pr, events, prDeadlineMs: deps.prDeadlineMs },
      epic,
    );
    // (a PLAN left unfinished is not complete work either)
    const v = epicVerdict(epic, facts);
    if (v.kind !== "close") return refuse(notReady(epic, v));
    if (!intent) await exec(closeIntentCommand(epic), "all children closed, all child PRs merged");
    const out = await deps.store.apply(epic, {
      name: "close",
      params: { actor: "AgentA", holder_gone: false, recheck: false },
    });
    if (!out.ok) {
      await exec(`epic close ${epic} close`, out.reason, false);
      return {
        code: 1,
        out: [],
        err: [`baton: refused: ${out.reason}; the close was not applied`],
        wrote: true,
      };
    }
    await exec(closeDoneCommand(epic));
    return { code: 0, out: [`ok: ${epic} is closed`], err: [], wrote: true };
  } catch (e) {
    return {
      code: 1,
      out: [],
      err: [`baton: epic close failed: ${msg(e)}; run the same line again`],
      wrote: false,
    };
  } finally {
    await release?.().catch(() => {});
    await releaseDispatch?.().catch(() => {});
  }
}
