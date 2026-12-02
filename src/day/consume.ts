// S8: the consuming effect of one handoff item (spec Appendix A S8; sk-ief1: nothing is dropped).
//
// Every kind of the closed table (src/day/handoff.ts `CONSUMERS`) has the SAME shape of effect,
// applied to the item's own subject:
//   1. VERIFY the subject against the live system (`verifyItem`: which source decides is per kind);
//   2. no longer open -> the verdict is `resolved`;
//      still open     -> the verdict is `open` and the work is really TAKEN OVER (`transferItem`):
//        - a task held by a worker that is gone (not registered, retired, or stopped and absent in
//          the adapter after S6 gave up) is RELEASED back to the unassigned open queue (the model's
//          orchestrator `release`); a task whose holder is alive is left to it;
//        - work owned by a predecessor orchestrator SESSION (a pending review, an `other` turn, an
//          unrouted scene, an open ASK / judge / RECEIVE / DISPATCH, the turns it was typed) is
//          handed to the day-start session: ONE L1 event `session_adopt {from, to}` makes every
//          session-filtered query of the orchestrator flow read the work as the new session's
//          (src/log/adopt.ts), and the predecessor's OPEN actions are closed `superseded` so the
//          ordinary decision issues them again to the new session (a superseded RECEIVE no longer
//          references its turn, so the turn is received again; a superseded RULE_REVIEW clears
//          nothing). The predecessor decides nothing about it afterwards and is not woken;
//        - an open gate stays `WAIT gate:<id>`: it is global, not a session's.
//      A transfer that cannot be done truthfully (a partial effect under an open action, a store
//      that cannot be read or written) throws: S8 REPORTs and stays, the item is not consumed.
//   3. the verdict is recorded once (L1 `day s8 <record> <item> verdict`), then the transfer runs
//      (idempotent: a retry honours the verdict and completes what is missing), then the item is
//      marked consumed in handoff.json (`consumed`, `outcome`, `consumed_at`).
// A kind that is not in the table has no consumer: `verifyItem` throws and S8 fails closed.

import { pendingReview } from "../core/review.ts";
import type { ActionLog, ActionRecord, LogEvent } from "../log/actions.ts";
import { isAdoptedAway } from "../log/adopt.ts";
import type { SessionRegistry } from "../log/sessions.ts";
import type { RuntimeAdapter } from "../runtime/port.ts";
import { pendingOther } from "../request/other.ts";
import { foldScenes, judgeIntent } from "../request/scene.ts";
import { type HandoffKind, isHandoffKind } from "./handoff.ts";
import type { DayState } from "./state.ts";
import { execOf, key, type StepCaller, writeExec } from "./steps.ts";

export type Verdict = "open" | "resolved";

/** What S8 reads of a task: `status` is `open` while it is not closed. */
export interface TaskInfo {
  status: "open" | "closed" | "missing";
  /** Who holds it: only a `worker`'s task can be given back. */
  holder: "none" | "user" | "orchestrator" | "worker";
  assignee: string;
}

export interface ConsumeDeps {
  registry: Pick<SessionRegistry, "get">;
  runtime: Pick<RuntimeAdapter, "state"> | undefined;
  log: ActionLog;
  taskInfo?(id: string): Promise<TaskInfo>;
  /**
   * Give the task back to the unassigned open queue (the model's orchestrator `release` for a
   * holder that is gone), guarded on the holder read; throws when the store refuses or fails.
   */
  releaseTask?(id: string, holder: string): Promise<void>;
  /** Gates that wait for the user, read from the gate store ALWAYS (never a shortcut to `none`). */
  verifyGates?(): Promise<string[]>;
}

/** Who runs the step and under which record (the L1 records of a reclaim / an adoption). */
export interface ConsumeCtx {
  who: StepCaller;
  record: string;
  /** The day-start orchestrator session: the one that takes the work over. */
  to: string | null;
}

const live = (a: ActionRecord | undefined) => !!a && !a.done_at;
/** An action S8 closed `superseded` when it handed its session's work over: still taken over. */
const handedOver = (events: readonly LogEvent[], a: ActionRecord | undefined) =>
  !!a && a.result === "superseded" && isAdoptedAway(events, a.session);

/**
 * Is the holder of a task gone? Registered nowhere (L6), retired / retiring, or stopped in L6 and
 * absent in the adapter (S6 resumed what it could; one still stopped now is one it gave up on). A
 * session L6 says is up is alive. An adapter state that cannot be read throws: never a reclaim.
 */
async function holderGone(deps: ConsumeDeps, name: string): Promise<boolean> {
  const rec = await deps.registry.get(name);
  if (!rec) return true;
  if (rec.state === "retired" || rec.state === "retiring") return true;
  if (rec.state !== "stopped") return false;
  if (!deps.runtime) throw new Error("no runtime adapter to read the state of " + name);
  const s = await deps.runtime.state(rec.handle);
  if (s === "absent" || s === "exited") return true;
  if (s === "unknown") throw new Error(`the adapter state of ${name} could not be read`);
  return false; // started by hand: alive
}

/**
 * The verdict for one item; throws when the subject cannot be read (S8 stays) or has no consumer.
 * A held task whose holder is gone is released HERE (the verdict is recorded after the write): the
 * reclaim is an L1 exec recorded before the write, re-checks the holder right before it, and a task
 * that is no longer held by that holder reads as done.
 */
export async function verifyItem(
  deps: ConsumeDeps,
  day: Pick<DayState, "rpend">,
  item: { id?: string; kind: string; ref: string },
  events: LogEvent[],
  actions: Map<string, ActionRecord>,
  ctx?: ConsumeCtx,
): Promise<Verdict> {
  if (!isHandoffKind(item.kind)) {
    throw new Error(`no consuming action exists for the item kind ${item.kind}`);
  }
  const kind: HandoffKind = item.kind;
  switch (kind) {
    case "unconfirmed_worker": {
      const rec = await deps.registry.get(item.ref);
      if (!rec || rec.state === "retired" || rec.state === "retiring") return "resolved";
      if (rec.state === "stopped") return "open"; // S6 reported it after three failed resumes
      if (!deps.runtime) throw new Error("no runtime adapter to read the state of " + item.ref);
      const s = await deps.runtime.state(rec.handle);
      if (s === "absent" || s === "exited") return "open"; // absent but not stopped in L6
      if (s === "unknown") throw new Error(`the adapter state of ${item.ref} could not be read`);
      return "resolved"; // running: treated as working
    }
    case "held_task":
      return await verifyHeldTask(deps, item, ctx);
    case "open_gate": {
      if (!deps.verifyGates) throw new Error("the gate store cannot be read (no beads dir)");
      return (await deps.verifyGates()).includes(item.ref) ? "open" : "resolved";
    }
    case "pending_review":
      return pendingReview(events).some((p) => p.ref === item.ref) ? "open" : "resolved";
    case "unrouted_scene":
      return foldScenes(events).states.some((s) =>
          s.scene.id === item.ref && s.routed === undefined
        )
        ? "open"
        : "resolved";
    case "pending_other":
      return pendingOther(events).some((p) => p.turn === item.ref) ? "open" : "resolved";
    case "open_ask":
    case "open_judge":
    case "open_receive":
    case "open_dispatch": {
      const a = actions.get(item.ref);
      return live(a) || handedOver(events, a) ? "open" : "resolved";
    }
    case "pending_rollover":
      return day.rpend ? "open" : "resolved";
  }
}

async function verifyHeldTask(
  deps: ConsumeDeps,
  item: { id?: string; ref: string },
  ctx: ConsumeCtx | undefined,
): Promise<Verdict> {
  if (!deps.taskInfo) {
    throw new Error("the task store cannot be read (no beads dir): " + item.ref);
  }
  let t = await deps.taskInfo(item.ref);
  if (t.status !== "open") return "resolved";
  // nobody, the user or an orchestrator holds it: not a gone worker's, the ordinary flow has it
  if (t.holder !== "worker") return "open";
  const holder = t.assignee;
  if (!(await holderGone(deps, holder))) return "open"; // alive or resumed: its holder keeps it
  if (!ctx) throw new Error(`the task ${item.ref} of a gone holder needs a step to be reclaimed`);
  if (!deps.releaseTask) {
    throw new Error(
      `the task ${item.ref} is held by ${holder}, which is gone, and the task store cannot ` +
        "release it (no beads dir)",
    );
  }
  // the intent comes BEFORE the write, once per item
  const cmd = `${key("s8", ctx.record, item.id ?? `held_task:${item.ref}`)} reclaim`;
  if (!(await execOf(deps, cmd))) await writeExec(deps, ctx.who, cmd, true, `from=${holder}`);
  // the premise, read again RIGHT BEFORE the write: the task and its holder as they are NOW
  t = await deps.taskInfo(item.ref);
  if (t.status !== "open") return "resolved";
  if (t.holder !== "worker" || t.assignee !== holder) return "open"; // it changed hands meanwhile
  if (!(await holderGone(deps, holder))) return "open"; // resumed meanwhile
  await deps.releaseTask(item.ref, holder);
  const after = await deps.taskInfo(item.ref);
  if (after.status === "open" && after.holder === "worker" && after.assignee === holder) {
    throw new Error(`the task ${item.ref} is still held by ${holder} after the release`);
  }
  await writeExec(deps, ctx.who, `${cmd}ed`, true, `from=${holder}`); // `... reclaimed`
  return "open";
}

// ---- the transfer of session-owned work -----------------------------------------------------------

/** The session that owns the subject of an item, or undefined when it is not session-owned. */
function ownerOf(
  item: { kind: string; ref: string },
  events: LogEvent[],
  actions: Map<string, ActionRecord>,
): string | undefined {
  switch (item.kind) {
    case "pending_review":
      return pendingReview(events).find((p) => p.ref === item.ref)?.session;
    case "unrouted_scene":
      return foldScenes(events).states.find((s) => s.scene.id === item.ref)?.scene.session;
    case "pending_other":
      return pendingOther(events).find((p) => p.turn === item.ref)?.session;
    case "open_ask":
    case "open_judge":
    case "open_receive":
    case "open_dispatch":
      return actions.get(item.ref)?.session;
    default:
      return undefined;
  }
}

/** The open actions of a predecessor the ordinary decision issues again to the new session. */
const isHandOverAction = (a: ActionRecord) =>
  a.role === "orchestrator" && !a.done_at &&
  (a.kind === "RECEIVE" || a.kind === "ASK" || a.kind === "RULE_REVIEW" || a.kind === "DISPATCH" ||
    (a.kind === "WORK" && a.detail === "judge"));

const execUnder = (events: LogEvent[], id: string, prefix = "") =>
  events.some((e) => e.type === "exec" && e.ok && e.id === id && e.command.startsWith(prefix));

/**
 * Hand the work of the item's owner session over to the day-start session. Idempotent. Everything
 * that could refuse is checked BEFORE the first write; a refusal throws (S8 stays, nothing moved).
 * Returns the ids of the actions it closed `superseded`.
 */
export async function transferItem(
  deps: ConsumeDeps,
  item: { kind: string; ref: string },
  ctx: ConsumeCtx,
): Promise<{ from?: string; superseded: string[] }> {
  const events = await deps.log.events();
  const actions = await deps.log.actions();
  const from = ownerOf(item, events, actions);
  if (from === undefined || from === ctx.to) return { superseded: [] };
  if (!ctx.to) throw new Error("the day-start orchestrator session is unknown; nothing moved");
  const sweep: ActionRecord[] = [];
  for (const a of actions.values()) {
    if (a.session !== from || !isHandOverAction(a)) continue;
    // a committed judgment is finished by the new session's own ladder (never dropped)
    if (a.kind === "WORK" && judgeIntent(events, a.id)) continue;
    if (a.kind === "ASK" && execUnder(events, a.id, "gate open ")) {
      throw new Error(
        `the ASK ${a.id} of ${from} already opened its gate but is not closed: finish it ` +
          "(`baton done`) before the day start takes it over; nothing moved",
      );
    }
    if ((a.kind === "RECEIVE" || a.kind === "RULE_REVIEW") && execUnder(events, a.id)) {
      throw new Error(
        `the ${a.kind} ${a.id} of ${from} has a partial effect recorded but is not closed: ` +
          "finish it (`baton done`) before the day start takes it over; nothing moved",
      );
    }
    sweep.push(a);
  }
  // the adoption is an L1 event, written before the closes (a retry finds it and goes on)
  await deps.log.adopt({ from, to: ctx.to, record: ctx.record });
  const superseded: string[] = [];
  for (const a of sweep) {
    const now = (await deps.log.actions()).get(a.id);
    if (now && !now.done_at) {
      await deps.log.done(a.id, "superseded");
      superseded.push(a.id);
    }
  }
  return { from, superseded };
}
