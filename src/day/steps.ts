// The day end, away and pause steps (spec Appendix A E1-E8, away E1-E4, pause E1-E4 + E7; model
// spec/lifecycle.fsl) as commands the runtime executes: `begin` (from RECEIVE `away` / `pause` /
// `day_end`), `baton day e1 ... e8`. A pause stops the workers with the `away` record (a worker
// gets `STOP away`: it cannot tell a pause from an away); only the machine knows (`mode`).
// (PR A of child 7; the day start, return, handoff consumption and the rollover flag are PR B:
// src/day/start.ts.)
//
// Every step, when it RUNS:
//   1. takes the ONE gate lock (so two runs, a `next` and a RECEIVE never interleave) and reads
//      day.json; a record id that is not the current one is refused naming the current one; a step
//      the machine already passed is `already committed` (exit 0, nothing written); a step that is
//      still ahead is refused;
//   2. re-checks its premise against the real facts (L6, adapter, L1, files) and asks the verified
//      port (src/core/lifecycle.ts) whether the transition is legal on the projected state
//      (src/day/projection.ts); a refusal fails closed (nothing written, the step is not taken);
//   3. records its INTENT first (an L1 `exec`, `day <step> <record> [<worker>] intent`), then the
//      effect, then the advance of day.json, then a `done` exec. A retry finds the intent and
//      completes only what is missing: it never stops, notifies or reports a second time, and a retry
//      whose intent differs from the committed one is refused naming the committed one;
//   4. a step that fails after its stated retries (one retry of an adapter call) records a REPORT
//      (L1 exec `REPORT day_step_failed ...`, once per step, record and worker) and the machine
//      STAYS at that step: the next tick wakes the orchestrator, whose next `next` RUNs it again.

import type { StopReason } from "../core/actions.ts";
import type { Ad, Last, Phase } from "../core/lifecycle.ts";
import type { ActionLog, ActionRecord, Clock } from "../log/actions.ts";
import { readLifecycleFile } from "../log/lifecycle.ts";
import type { SessionRecord, SessionRegistry } from "../log/sessions.ts";
import type { RuntimeAdapter } from "../runtime/port.ts";
import type { GateLock } from "../request/gate_flow.ts";
import { replaceMachineRecord } from "../request/lifecycle_write.ts";
import { notifySession } from "../dispatch/notify.ts";
import type { UsageReading } from "../dispatch/types.ts";
import { textHash } from "../audit/hash.ts";
import { snapshot } from "../tick/tick.ts";
import {
  buildItems,
  type HandoffItem,
  hasUnconsumed,
  mergeHandoff,
  readHandoff,
  scanOpenThings,
  writeHandoff,
} from "./handoff.ts";
import {
  allStopped,
  type DayFacts,
  legalAll,
  legalPhase,
  legalTimeout,
  legalWorker,
  type WorkerFact,
} from "./projection.ts";
import {
  type DayState,
  DayStateError,
  type DayStepName,
  readDay,
  type StartStepName,
  stepCommand,
  writeDay,
} from "./state.ts";
import { disableSwitch, readSwitch, type RunHook } from "./trigger.ts";
import { readFlag } from "./rollover.ts";
import { runStartStep } from "./start.ts";
import type { TaskInfo } from "./consume.ts";

/** E3 gives up on workers that do not stop within this long (spec Appendix A E3: 30 min). */
export const E3_TIMEOUT_MS = 30 * 60_000;
/** An adapter call is tried once more before the step is reported (the stated retry). */
export const ATTEMPTS = 2;

export const REPORT_PREFIX = "REPORT ";
/** The L5 usage record file (E5): one JSON line per day end. */
export const USAGE_SAMPLES_FILE = "usage-samples.jsonl";

export interface DayDeps {
  stateDir: string;
  log: ActionLog;
  clock: Clock;
  newId(): string;
  newUuid?(): string;
  registry: Pick<SessionRegistry, "list" | "get" | "upsert">;
  runtime:
    | Pick<RuntimeAdapter, "state" | "notify" | "stop"> & Partial<Pick<RuntimeAdapter, "resume">>
    | undefined;
  /** The ONE gate lock; absent in a single-process caller. */
  lock?: GateLock;
  /** S3: the audit catch-up (the same code path as `baton audit`); returns its summary. */
  audit?(): Promise<unknown>;
  /** S4: deferred tasks whose wake time passed and tasks past their due; throws when unreadable. */
  listTimed?(now: Date): Promise<TimedListing>;
  /** S8: the status and holder of a task in the task store (held_task items); throws when unreadable. */
  taskInfo?(id: string): Promise<TaskInfo>;
  /**
   * S8: give a task whose holder is gone back to the unassigned open queue (the model's
   * orchestrator `release`), guarded on the holder that was read; throws when the store refuses.
   */
  releaseTask?(id: string, holder: string): Promise<void>;
  /**
   * S8: the gates that wait for the user, read from the gate store every time (E6's `openGates`
   * may answer `none` without reading when no gate was ever opened: S8 never takes that shortcut,
   * an item is not resolved on a guess); throws when the store cannot be read.
   */
  verifyGates?(): Promise<string[]>;
  /** S5: the dispatch policy's five-hour limit (the throttle the dispatch already applies). */
  fiveHourLimit?: number;
  /** S1: the orchestrator's own Claude session id, when known (`CLAUDE_SESSION_ID`). */
  claudeSessionId?: string;
  /** S1: the working directory recorded for a self-registered orchestrator. */
  cwd?: string;
  /** Reads policy.json / evidence files (tests); default the file system. */
  read?(path: string): Promise<string>;
  /** The current usage reading (E5). */
  readUsage?(): Promise<UsageReading>;
  /** Open tasks held by the given workers (E6); throws when the task store cannot be read. */
  heldTasks?(workers: string[]): Promise<{ worker: string; task: string }[]>;
  /** Gates that wait for the user (E6); throws when the gate store cannot be read. */
  openGates?(): Promise<string[]>;
  /** The E7 hook runner (no shell); absent = a configured hook cannot run (the step fails). */
  runHook?: RunHook;
  e3TimeoutMs?: number;
}

/** Who a step command runs for, in L1: the open RUN action it executes, or just a session name. */
export interface StepCaller {
  actionId?: string | null;
  session: string;
}

/** What S4 lists (read-only); ids only. */
export interface TimedListing {
  /** Deferred tasks whose wake time is at or before now. */
  wakeDue: string[];
  /** Open tasks (and requests) past their due date. */
  overdue: string[];
}

export interface StepOutcome {
  ok: boolean;
  lines: string[];
  error?: string;
  phase?: Phase;
  /** True when the step had already been committed (nothing was written by this run). */
  already?: boolean;
}

export const fail = (error: string, lines: string[] = []): StepOutcome => ({
  ok: false,
  error,
  lines,
});
export const msg = (e: unknown) => e instanceof Error ? e.message : String(e);

const STEP_PHASE: Record<DayStepName, Phase> = {
  e1: "E1",
  e2: "E2",
  e3: "E3",
  e4: "E4",
  e5: "E5",
  e6: "E6",
  e7: "E7",
  e8: "E8",
};
/** The phase a step (E, S or rollover) runs at. */
export const phaseOfStep = (step: DayStepName | StartStepName): Phase =>
  step === "rollover" ? "RollingOver" : (STEP_PHASE as Record<string, Phase>)[step] ??
    (step.toUpperCase() as Phase);

const RANK: Partial<Record<Phase, number>> = {
  E1: 1,
  E2: 2,
  E3: 3,
  E4: 4,
  E5: 5,
  E6: 6,
  E7: 7,
  E8: 8,
  Away: 9,
  Paused: 9,
  Off: 9,
};

export async function underLock<T>(
  lock: GateLock | undefined,
  fn: () => Promise<T>,
): Promise<T | { lockError: string }> {
  if (!lock) return await fn();
  let release: () => Promise<void>;
  try {
    release = await lock();
  } catch (e) {
    return { lockError: msg(e) };
  }
  try {
    return await fn();
  } finally {
    await release().catch(() => {});
  }
}

export const isLockError = (x: unknown): x is { lockError: string } =>
  typeof x === "object" && x !== null && "lockError" in x;

export const lockFailure = (m: string) =>
  fail(`the gate lock could not be taken (${m}); nothing was written, retry`);

/** The kind of the lifecycle record a mode writes: a pause writes the `away` record. */
const kindOf = (mode: DayState["mode"]): "day_end" | "away" | undefined =>
  mode === "KDayEnd" ? "day_end" : mode === "KAway" || mode === "KPause" ? "away" : undefined;

const modeName = (mode: DayState["mode"]): string =>
  mode === "KDayEnd" ? "day_end" : mode === "KAway" ? "away" : mode === "KPause" ? "pause" : "none";

// ---- L1 records of a step ----------------------------------------------------------------------

export const key = (step: string, record: string, worker?: string) =>
  `day ${step} ${record}${worker ? ` ${worker}` : ""}`;

export async function execOf(deps: Pick<DayDeps, "log">, command: string) {
  return (await deps.log.events()).find((e) => e.type === "exec" && e.command === command);
}

export async function writeExec(
  deps: Pick<DayDeps, "log">,
  who: StepCaller,
  command: string,
  ok: boolean,
  detail?: string,
): Promise<void> {
  await deps.log.exec({ id: who.actionId ?? null, session: who.session, command, ok, detail });
}

/**
 * Record the intent of a step (or of one worker's part of it) once. A retry finds it and returns
 * `retry`; a retry whose parameters differ from the committed intent is `conflict`, naming it.
 */
export async function intent(
  deps: DayDeps,
  who: StepCaller,
  step: string,
  record: string,
  worker: string | undefined,
  params: string,
): Promise<"new" | "retry" | { conflict: string }> {
  const command = `${key(step, record, worker)} intent`;
  const prior = await execOf(deps, command);
  if (!prior || prior.type !== "exec") {
    await writeExec(deps, who, command, true, params);
    return "new";
  }
  if ((prior.detail ?? "") !== params) {
    return {
      conflict: `${command} is already committed with \`${prior.detail ?? ""}\`, not \`${params}\``,
    };
  }
  return "retry";
}

/** A REPORT: an L1 exec, once per (topic, record, worker). Returns the printed line. */
export async function report(
  deps: DayDeps,
  who: StepCaller,
  topic: string,
  record: string,
  worker: string | undefined,
  text: string,
  ok = true,
): Promise<string> {
  const command = `${REPORT_PREFIX}${topic} ${record}${worker ? ` ${worker}` : ""}`;
  if (!(await execOf(deps, command))) await writeExec(deps, who, command, ok, text);
  return `REPORT ${topic}: ${text}`;
}

/** The REPORT of a failed step; the machine stays at it. */
export async function failStep(
  deps: DayDeps,
  who: StepCaller,
  step: DayStepName | StartStepName,
  record: string,
  worker: string | undefined,
  why: string,
): Promise<StepOutcome> {
  const line = await report(deps, who, `day_step_failed ${step}`, record, worker, why, false);
  // mark the attempt failed: the orchestrator waits (no loop of RUNs), `tick` retries the step
  try {
    const day = await readDay(deps.stateDir);
    if (day.phase === phaseOfStep(step) && day.record === record) {
      await writeDay(deps.stateDir, { ...day, failed: { step, record, reason: why } });
    }
  } catch { /* the REPORT is written; the marker is best effort */ }
  return {
    ok: false,
    error: `${step}: ${why}; the machine stays at ${phaseOfStep(step)}`,
    lines: [line],
  };
}

// ---- facts -------------------------------------------------------------------------------------

const LAST_OF: Record<string, Last> = { day_end: "LStopDE", away: "LStopAway" };

function lastFacts(
  actions: ActionRecord[],
  session: string,
  record: string | null,
): { last: Last; sr: boolean; turn: "AtNext" | "Acting" } {
  const mine = actions.filter((a) => a.session === session);
  const a = mine[mine.length - 1];
  const open = mine.filter((x) => !x.done_at && x.kind !== "WAIT" && x.kind !== "STOP");
  const turn = open.length ? "Acting" : "AtNext";
  if (!a) return { last: "LNone", sr: false, turn };
  let last: Last;
  let sr = false;
  switch (a.kind) {
    case "STOP":
      last = LAST_OF[a.detail ?? ""] ?? "LWait";
      sr = !!record && last !== "LWait" &&
        (a.input as { record?: unknown } | null)?.record === record;
      break;
    case "WAIT":
      last = "LWait";
      break;
    case "ROLLOVER":
      last = "LRoll";
      break;
    default:
      last = "LCan";
  }
  return { last, sr, turn };
}

function adOf(state: string): { ad: Ad; known: boolean } {
  if (state === "absent" || state === "exited") return { ad: "Absent", known: true };
  if (state === "idle") return { ad: "Idle", known: true };
  return { ad: "Working", known: state !== "unknown" };
}

/** The workers of the machine: L6 role `worker`, not retired or retiring. */
export async function machineWorkers(deps: DayDeps): Promise<SessionRecord[]> {
  return (await deps.registry.list()).filter((r) =>
    r.role === "worker" && r.state !== "retired" && r.state !== "retiring"
  );
}

/** Project the real facts (see src/day/projection.ts for where every field comes from). */
export async function loadFacts(
  deps: DayDeps,
  day: DayState,
  /**
   * How the port fact `ho` is read. `strict` (E6, E7, E8): a handoff that cannot be read fails the
   * step. `none` (S1, S8 read the handoff themselves, and fail closed). `tolerant` (every other
   * step, the default): a presence check where an unreadable file counts as holding items
   * (fail-safe), so a corrupt handoff.json never blocks a step that does not depend on it.
   */
  opts: { handoff?: "strict" | "tolerant" | "none" } = {},
): Promise<DayFacts> {
  const mode = opts.handoff ?? "tolerant";
  let ho = false;
  if (mode === "strict") ho = hasUnconsumed(await readHandoff(deps.stateDir));
  else if (mode === "tolerant") {
    try {
      ho = hasUnconsumed(await readHandoff(deps.stateDir));
    } catch {
      ho = true;
    }
  }
  const lc = await readLifecycleFile(deps.stateDir);
  const actions = [...(await deps.log.actions()).values()];
  const workers: WorkerFact[] = [];
  for (const rec of await machineWorkers(deps)) {
    let state = "unknown";
    if (rec.state === "stopped") {
      // L6 `stopped` means the adapter confirmed `absent` (the model's P_stopped_absent): a
      // stopped worker is projected as absent and never touched, whatever the adapter says now
      state = "absent";
    } else {
      try {
        if (deps.runtime) state = await deps.runtime.state(rec.handle);
      } catch { /* unreadable: projected as Working, never stopped or marked */ }
    }
    const { ad, known } = adOf(state);
    const lf = lastFacts(actions, rec.id, day.record);
    const w = day.workers[rec.id];
    workers.push({
      id: rec.id,
      l6: rec.state === "stopped" ? "Stopped" : "Active",
      ad,
      adapterKnown: known,
      last: lf.last,
      sr: lf.sr,
      turn: lf.turn,
      nt: w?.nt ?? false,
      tries: w?.tries ?? 0,
      done6: w?.done6 ?? false,
    });
  }
  return {
    day,
    rde: lc.kinds.includes("day_end"),
    raw: lc.kinds.includes("away"),
    trig: (await readSwitch(deps.stateDir, "trigger")).enabled,
    coll: (await readSwitch(deps.stateDir, "collector")).enabled,
    ho,
    items: false,
    flag: await readFlag(deps.stateDir, deps.read),
    workers,
  };
}

// ---- begin -------------------------------------------------------------------------------------

export type BeginOutcome =
  | { ok: true; record: string; already: boolean; message: string }
  | { ok: false; refused: string; transient?: true };

/**
 * begin_away / begin_pause (only from `running`) / begin_day_end (from `running` or `away`): mint the record
 * instance id and put the machine at E1. E1 writes the lifecycle record; nothing is written to
 * lifecycle.json here. A begin that does not fit the machine is refused (visibly: the caller prints
 * it and records it), and the same begin again while its shutdown runs is idempotent.
 */
export async function beginDay(
  deps: Pick<DayDeps, "stateDir" | "log" | "lock" | "newUuid">,
  kind: "away" | "pause" | "day_end",
  who: StepCaller,
): Promise<BeginOutcome> {
  const r = await underLock(deps.lock, async (): Promise<BeginOutcome> => {
    let day: DayState;
    try {
      day = await readDay(deps.stateDir);
    } catch (e) {
      return {
        ok: false,
        transient: true,
        refused: `the day state is unreadable (${msg(e)}); nothing was started`,
      };
    }
    const want = kind === "away" ? "KAway" : kind === "pause" ? "KPause" : "KDayEnd";
    const p = day.phase;
    const shutting = p === "E1" || p === "E2" || p === "E3" || p === "E4" ||
      p === "E5" || p === "E6" || p === "E7" || p === "E8";
    if (shutting) {
      if (day.mode === want) {
        return {
          ok: true,
          record: day.record ?? "",
          already: true,
          message: `${kind} is already in progress (the machine is at ${p})`,
        };
      }
      return {
        ok: false,
        refused: kind === "day_end" && day.mode === "KAway"
          ? `away is in progress (the machine is at ${p}); report day_end again once it is in the ` +
            "`away` phase"
          : `${modeName(day.mode)} is in progress (the machine is at ${p}); ` +
            `${kind} is refused while ${modeName(day.mode)} is active`,
      };
    }
    if (p !== "Running" && p !== "Away") {
      return {
        ok: false,
        refused: `the machine is at ${p}: ${kind} starts only from running` +
          (kind === "day_end" ? " or away" : "") +
          (p === "Off"
            ? " (the day is off: the next orchestrator session's first `next` starts " +
              "the day)"
            : "") +
          (p === "Paused"
            ? " (the day is paused: first end the pause by reporting the user's resume turn: " +
              "`baton done <the RECEIVE action id> --result resume`)"
            : ""),
      };
    }
    if (kind === "pause" && p === "Away") {
      return {
        ok: false,
        refused:
          "pause starts only from running (report `return` first, or `day_end` to end the day)",
      };
    }
    if (kind === "away" && p === "Away") {
      return {
        ok: false,
        refused: "away is already active (report `return` first, or `day_end` to end the day)",
      };
    }
    // legacy: a day_end record written outside the machine keeps refusing `away` and `pause`
    const lc = await readLifecycleFile(deps.stateDir);
    if ((kind === "away" || kind === "pause") && lc.kinds.includes("day_end")) {
      return { ok: false, refused: `${kind} is refused while day_end is active` };
    }
    const facts: DayFacts = {
      day,
      rde: lc.kinds.includes("day_end"),
      raw: lc.kinds.includes("away"),
      trig: true,
      coll: true,
      ho: false,
      items: false,
      workers: [],
    };
    const legal = legalPhase(
      facts,
      kind === "away" ? "begin_away" : kind === "pause" ? "begin_pause" : "begin_day_end",
    );
    if (!legal.ok) return { ok: false, refused: legal.reason };
    // The begin intent comes BEFORE day.json: a crash between the two leaves the intent (this
    // RECEIVE, the kind and the record) and a retry of the same token completes with the same record.
    let record = (deps.newUuid ?? (() => crypto.randomUUID()))();
    if (who.actionId) {
      for (const e of await deps.log.events()) {
        if (e.type !== "exec" || e.id !== who.actionId || !e.ok) continue;
        const m = /^day begin (away|pause|day_end) (\S+)$/.exec(e.command);
        if (!m) continue;
        if (m[1] !== kind) {
          return {
            ok: false,
            refused: `this RECEIVE already began \`${m[1]}\` (record ${m[2]}); nothing was written`,
          };
        }
        record = m[2];
        break;
      }
    }
    const intentCmd = `day begin ${kind} ${record}`;
    if (!(await execOf(deps, intentCmd))) {
      await writeExec(deps, who, intentCmd, true, `from ${p}`);
    }
    const next: DayState = {
      ...day,
      phase: legal.state.phase,
      mode: legal.state.mode,
      ret: legal.state.ret,
      record,
      begun_at: deps.log.now(),
      e3_deadline: null,
      to4: false,
      workers: {},
      unconfirmed: [],
      handoff: { written: false, consumed: 0 },
      failed: null,
    };
    await writeDay(deps.stateDir, next);
    return { ok: true, record, already: false, message: `${kind} begun: the machine is at E1` };
  }).catch((e): BeginOutcome => ({
    ok: false,
    transient: true,
    refused: `the begin could not be written (${msg(e)}); retry`,
  }));
  if (isLockError(r)) {
    return {
      ok: false,
      transient: true,
      refused: `the gate lock could not be taken (${r.lockError}); nothing was written, retry`,
    };
  }
  return r;
}

// ---- the steps ---------------------------------------------------------------------------------

export interface StepOpts {
  /** The record id the printed command line carries. */
  record?: string;
  /** S6: the worker to work on (default: the next one that needs an action). */
  worker?: string;
  /** S8: the item to consume (default: the next unconsumed one). */
  item?: string;
}

/** Run one step (E3 runs one pass of it). */
export async function runStep(
  deps: DayDeps,
  step: DayStepName | StartStepName,
  who: StepCaller,
  opts: StepOpts = {},
): Promise<StepOutcome> {
  if (step === "e3") return await e3Pass(deps, who, opts);
  if (step.startsWith("s") || step === "rollover") {
    const r = await underLock(
      deps.lock,
      () => runStartStep(deps, step as StartStepName, who, opts),
    );
    return isLockError(r) ? lockFailure(r.lockError) : r;
  }
  const r = await underLock(deps.lock, () => stepUnderLock(deps, step as DayStepName, who, opts));
  return isLockError(r) ? lockFailure(r.lockError) : r;
}

/** The common premise check of a step under the lock; `go` runs when the machine is at the step. */
async function gate(
  deps: DayDeps,
  step: DayStepName,
  opts: StepOpts,
): Promise<{ day: DayState; record: string } | StepOutcome> {
  let day: DayState;
  try {
    day = await readDay(deps.stateDir);
  } catch (e) {
    return fail(e instanceof DayStateError ? e.message : msg(e));
  }
  if (!day.record || day.mode === "KNone") {
    return fail(`day ${step}: no shutdown is in progress (the machine is at ${day.phase})`);
  }
  if (opts.record !== undefined && opts.record !== day.record) {
    return fail(
      `day ${step}: record ${opts.record} is not the current record (${day.record}); nothing was done`,
    );
  }
  const want = STEP_PHASE[step];
  if (day.mode === "KAway" && RANK[want]! >= 5) {
    return fail(`day ${step}: away mode runs E1-E4 only; nothing was done`);
  }
  // a pause runs E1-E4 and E7 (the trigger and the collector off); E5, E6 and E8 are the day end's
  if (day.mode === "KPause" && (step === "e5" || step === "e6" || step === "e8")) {
    return fail(`day ${step}: pause mode runs E1-E4 and E7 only; nothing was done`);
  }
  if (day.phase === want) return { day, record: day.record };
  const have = RANK[day.phase];
  if (have !== undefined && have > RANK[want]!) {
    return {
      ok: true,
      already: true,
      phase: day.phase,
      lines: [
        `day ${step} already committed under record ${day.record} (the machine is at ${day.phase})`,
      ],
    };
  }
  return fail(`day ${step}: the machine is at ${day.phase}, not ${want}; nothing was done`);
}

const isGate = (x: unknown): x is { day: DayState; record: string } =>
  typeof x === "object" && x !== null && "day" in x;

async function stepUnderLock(
  deps: DayDeps,
  step: DayStepName,
  who: StepCaller,
  opts: StepOpts,
): Promise<StepOutcome> {
  const g = await gate(deps, step, opts);
  if (!isGate(g)) return g;
  try {
    switch (step) {
      case "e1":
        return await e1(deps, who, g.day, g.record);
      case "e2":
        return await e2(deps, who, g.day, g.record);
      case "e4":
        return await e4(deps, who, g.day, g.record);
      case "e5":
        return await e5(deps, who, g.day, g.record);
      case "e6":
        return await e6(deps, who, g.day, g.record);
      case "e7":
        return await e7(deps, who, g.day, g.record);
      case "e8":
        return await e8(deps, who, g.day, g.record);
      default:
        return fail(`day ${step}: not a step command`);
    }
  } catch (e) {
    return await failStep(deps, who, step, g.record, undefined, msg(e));
  }
}

export function advance(day: DayState, phase: Phase, patch: Partial<DayState> = {}): DayState {
  return { ...day, ...patch, phase, failed: null };
}

// E1: create the record of kind <k>; it replaces any record of the machine's kinds.
async function e1(
  deps: DayDeps,
  who: StepCaller,
  day: DayState,
  record: string,
): Promise<StepOutcome> {
  const kind = kindOf(day.mode)!;
  const facts = await loadFacts(deps, day);
  const legal = legalPhase(facts, "e1");
  if (!legal.ok) return fail(`E1 is not legal: ${legal.reason}`);
  const it = await intent(deps, who, "e1", record, undefined, `kind=${kind}`);
  if (typeof it === "object") return fail(it.conflict);
  await replaceMachineRecord(deps.stateDir, kind, record);
  // a fresh record instance: nobody counts as notified under it
  const workers: DayState["workers"] = {};
  for (const w of facts.workers) workers[w.id] = { nt: false, tries: 0, done6: false };
  await writeDay(deps.stateDir, advance(day, legal.state.phase, { workers }));
  await writeExec(deps, who, `${key("e1", record)} done`, true);
  return {
    ok: true,
    phase: legal.state.phase,
    lines: [`E1: the ${kind} record ${record} is written`],
  };
}

// E2: notify each worker that is idle now, once per record instance.
async function e2(
  deps: DayDeps,
  who: StepCaller,
  day: DayState,
  record: string,
): Promise<StepOutcome> {
  const kind = kindOf(day.mode)!;
  const lines: string[] = [];
  const workers = { ...day.workers };
  let facts = await loadFacts(deps, day);
  const records = new Map((await machineWorkers(deps)).map((r) => [r.id, r]));
  let failure: string | undefined;
  let failed: string | undefined;
  for (const w of facts.workers) {
    if (w.l6 !== "Active" || w.nt || w.sr) continue;
    if (!w.adapterKnown) {
      failure ??= `the adapter state of ${w.id} could not be read`;
      failed ??= w.id;
      continue;
    }
    if (w.ad !== "Idle") continue; // working: not interrupted, it reaches STOP after its `done`
    const legal = legalWorker(facts, "e2_notify", w.id);
    if (!legal.ok) {
      failure ??= `e2_notify of ${w.id} is not legal: ${legal.reason}`;
      failed ??= w.id;
      continue;
    }
    const rec = records.get(w.id)!;
    const dkey = await textHash(`day_e2|${record}|${w.id}`);
    const it = await intent(deps, who, "e2", record, w.id, `kind=${kind}`);
    if (typeof it === "object") return fail(it.conflict);
    const events = await deps.log.events();
    const delivered = events.some((e) =>
      e.type === "delivery" && e.session === w.id && e.decision_key === dkey
    );
    // the marks of this worker's notify, in order: `sending` (before the call), `unsent` (the call
    // did not deliver), `notified`
    const marks = events.flatMap((e) => {
      if (e.type !== "exec") return [];
      const m = new RegExp(`^${key("e2", record, w.id)} (sending|unsent|notified)$`).exec(
        e.command,
      );
      return m ? [m[1]] : [];
    });
    let ok = delivered || marks.includes("notified");
    if (!ok && marks[marks.length - 1] === "sending") {
      // `sending` with no delivery and no `unsent`: the notify may have been sent (a crash between
      // the call and its record). It is never sent a second time.
      await writeExec(
        deps,
        who,
        `${key("e2", record, w.id)} notified`,
        true,
        "ambiguous: not repeated",
      );
      lines.push(`E2: ${w.id}: an earlier notify is not confirmed; it is not repeated`);
      ok = true;
    }
    for (let n = 0; !ok && n < ATTEMPTS; n++) {
      await writeExec(deps, who, `${key("e2", record, w.id)} sending`, true);
      const out = await notifySession(
        { runtime: deps.runtime, log: deps.log, newId: deps.newId, clock: deps.clock },
        rec,
        {
          actionable: true,
          label: `STOP ${kind}`,
          key: dkey,
          input: snapshot(w.id, {
            session: w.id,
            tasks: [],
            lifecycleStop: kind as StopReason,
            lifecycleRecord: record,
          }),
        },
        false,
      );
      if (out.outcome === "notified" || out.outcome === "already_notified") {
        await writeExec(deps, who, `${key("e2", record, w.id)} notified`, true);
        ok = true;
        continue;
      }
      await writeExec(deps, who, `${key("e2", record, w.id)} unsent`, false, out.detail);
      if (out.outcome === "skipped") {
        // not idle any more (it started working) or no longer a session to wake: nothing to send
        if (out.detail.startsWith("session is ")) {
          lines.push(`E2: ${w.id}: ${out.detail}; it is not interrupted`);
          break;
        }
        failure ??= `${w.id}: ${out.detail}`;
        failed ??= w.id;
      } else {
        failure ??= `${w.id}: ${out.detail}`;
        failed ??= w.id;
      }
    }
    if (ok) {
      workers[w.id] = { ...(workers[w.id] ?? { nt: false, tries: 0, done6: false }), nt: true };
      await writeDay(deps.stateDir, { ...day, workers });
      lines.push(`E2: ${w.id} is notified`);
    }
  }
  const cur = { ...day, workers };
  facts = await loadFacts(deps, cur);
  const done = legalAll(facts, "e2_done");
  if (!done.ok || failure) {
    return await failStep(
      deps,
      who,
      "e2",
      record,
      failed,
      failure ?? (done.ok ? "" : done.reason),
    );
  }
  const deadline = day.e3_deadline ??
    new Date(deps.clock().getTime() + (deps.e3TimeoutMs ?? E3_TIMEOUT_MS)).toISOString();
  await writeDay(deps.stateDir, advance(cur, done.state.phase, { e3_deadline: deadline }));
  await writeExec(deps, who, `${key("e2", record)} done`, true);
  lines.push(`E2 done: E3 waits until ${deadline} at the latest`);
  return { ok: true, phase: done.state.phase, lines };
}

// E3: one pass, driven by `tick` (and runnable by hand). One lock per unit of work.
export async function e3Pass(
  deps: DayDeps,
  who: StepCaller,
  opts: StepOpts = {},
): Promise<StepOutcome> {
  const lines: string[] = [];
  const first = await underLock(deps.lock, async () => {
    const g = await gate(deps, "e3", opts);
    if (!isGate(g)) return g;
    return { ids: (await loadFacts(deps, g.day)).workers.map((w) => w.id), record: g.record };
  });
  if (isLockError(first)) return lockFailure(first.lockError);
  if (!("ids" in first)) return first;
  let failure: StepOutcome | undefined;
  for (const id of first.ids) {
    const r = await underLock(deps.lock, async () => {
      const g = await gate(deps, "e3", { record: first.record });
      if (!isGate(g)) return g;
      try {
        return await e3Worker(deps, who, g.day, g.record, id, lines);
      } catch (e) {
        return await failStep(deps, who, "e3", g.record, id, msg(e));
      }
    });
    if (isLockError(r)) return lockFailure(r.lockError);
    // a worker that failed never blocks the others; the pass reports it at the end
    if (!r.ok && !failure) failure = r;
    if (r.already) break; // the machine left E3 meanwhile
  }
  const fin = await underLock(deps.lock, async () => {
    const g = await gate(deps, "e3", { record: first.record });
    if (!isGate(g)) return g;
    return await e3Advance(deps, who, g.day, g.record);
  });
  if (isLockError(fin)) return lockFailure(fin.lockError);
  lines.push(...fin.lines);
  const out: StepOutcome = { ...fin, lines };
  if (failure && !out.error) {
    out.ok = false;
    out.error = failure.error;
    out.lines.push(...failure.lines);
  }
  return out;
}

async function e3Worker(
  deps: DayDeps,
  who: StepCaller,
  day: DayState,
  record: string,
  id: string,
  lines: string[],
): Promise<StepOutcome> {
  const kind = kindOf(day.mode)!;
  let facts = await loadFacts(deps, day);
  const w = facts.workers.find((x) => x.id === id);
  if (!w || w.l6 !== "Active") return { ok: true, lines };
  const markIt = async (): Promise<StepOutcome> => {
    const legal = legalWorker(facts, "e3_mark", id);
    if (!legal.ok) return fail(`E3: mark of ${id} is not legal: ${legal.reason}`);
    const it = await intent(deps, who, "e3.mark", record, id, "mark");
    if (typeof it === "object") return fail(it.conflict);
    const rec = await deps.registry.get(id);
    if (rec && rec.state !== "stopped") await deps.registry.upsert({ ...rec, state: "stopped" });
    await writeExec(deps, who, `${key("e3", record, id)} marked`, true);
    lines.push(`E3: ${id} is absent: marked stopped`);
    return { ok: true, lines };
  };
  if (w.ad === "Absent" && w.adapterKnown) return await markIt();
  // The adapter stop of this worker under this record was already taken (`stopped`): it is never
  // stopped a second time, whatever the adapter says now (an asynchronous exit may not show yet).
  // Only its absence is re-checked; the deadline of E3 still applies (e3Advance).
  if (await execOf(deps, `${key("e3", record, id)} stopped`)) {
    lines.push(`E3: ${id} was stopped; waiting for it to be confirmed absent`);
    return { ok: true, lines };
  }
  // Eligible: idle with a STOP <k> issued under the CURRENT record instance (`sr`), not merely a
  // last action of the same kind (a stale STOP of an earlier instance does not count).
  if (
    w.ad === "Idle" && w.sr && w.last === (kind === "day_end" ? "LStopDE" : "LStopAway")
  ) {
    const legal = legalWorker(facts, "e3_stop", id);
    if (!legal.ok) return fail(`E3: stop of ${id} is not legal: ${legal.reason}`);
    const rec = await deps.registry.get(id);
    if (!rec || !deps.runtime) return fail(`E3: no adapter to stop ${id}`);
    const it = await intent(deps, who, "e3.stop", record, id, "stop");
    if (typeof it === "object") return fail(it.conflict);
    let last = "";
    for (let n = 0; n < ATTEMPTS; n++) {
      // never stop twice: a worker the adapter already reports absent only needs the mark
      let state = "unknown";
      try {
        state = await deps.runtime.state(rec.handle);
      } catch { /* unreadable: not confirmed idle, so not stopped */ }
      if (state === "absent" || state === "exited") {
        last = "";
        break;
      }
      // stop() closes the pane without checking busy: only the LATEST read confirming idle may
      // stop. Anything else (working, a dialog, unreadable) is left to a later pass or the deadline.
      if (state !== "idle") {
        lines.push(`E3: ${id} is no longer confirmed idle (${state}); not stopped in this pass`);
        return { ok: true, lines };
      }
      try {
        await deps.runtime.stop(rec.handle);
        last = "";
        break;
      } catch (e) {
        last = msg(e);
      }
    }
    if (last) {
      return await failStep(deps, who, "e3", record, id, `adapter stop of ${id} failed: ${last}`);
    }
    await writeExec(deps, who, `${key("e3", record, id)} stopped`, true);
    facts = await loadFacts(deps, day);
    const after = facts.workers.find((x) => x.id === id);
    if (!after || after.ad !== "Absent") {
      // the stop was taken but the adapter still shows the worker: it may be exiting. It is not
      // stopped again; the next pass re-checks, and the E3 deadline ends the wait.
      lines.push(`E3: ${id} was stopped; it is not confirmed absent yet`);
      return { ok: true, lines };
    }
    return await markIt();
  }
  return { ok: true, lines };
}

/** The worker a committed E3 `timeout` was decided on, when every real worker has stopped since. */
const STRAGGLER: WorkerFact = {
  id: "",
  l6: "Active",
  ad: "Idle",
  adapterKnown: true,
  last: "LNone",
  sr: false,
  turn: "AtNext",
  nt: false,
  tries: 0,
  done6: false,
};

async function e3Advance(
  deps: DayDeps,
  who: StepCaller,
  day: DayState,
  record: string,
): Promise<StepOutcome> {
  const facts = await loadFacts(deps, day);
  // Both ends share the intent `e3.end`. A committed end is HONOURED, whichever way the facts
  // moved since (a straggler stopped after a `timeout` was committed, a worker appeared after a
  // `complete` was): it is never a conflict that wedges the step.
  const endIntent = await execOf(deps, `${key("e3.end", record)} intent`);
  const committed = endIntent?.type === "exec" ? endIntent.detail : undefined;
  if (committed === "complete" || (committed !== "timeout" && allStopped(facts))) {
    // a committed `complete` is legal on the facts it was committed on: every worker stopped
    const legal = legalAll(allStopped(facts) ? facts : { ...facts, workers: [] }, "e3_complete");
    if (!legal.ok) return fail(`E3 cannot complete: ${legal.reason}`);
    const it = await intent(deps, who, "e3.end", record, undefined, "complete");
    if (typeof it === "object") return fail(it.conflict);
    await writeDay(deps.stateDir, advance(day, legal.state.phase, { e3_deadline: null }));
    await writeExec(deps, who, `${key("e3", record)} done`, true, "all stopped");
    return {
      ok: true,
      phase: legal.state.phase,
      lines: [`E3 done: every worker is stopped (now ${legal.state.phase})`],
    };
  }
  const deadline = day.e3_deadline ? Date.parse(day.e3_deadline) : NaN;
  if (committed === "timeout" || (!Number.isNaN(deadline) && deps.clock().getTime() >= deadline)) {
    // a committed `timeout` is legal on the facts it was committed on: some worker was not stopped
    const legal = legalTimeout(
      committed === "timeout" && allStopped(facts) ? { ...facts, workers: [STRAGGLER] } : facts,
    );
    if (!legal.ok) return fail(`E3 cannot time out: ${legal.reason}`);
    const it = await intent(deps, who, "e3.end", record, undefined, "timeout");
    if (typeof it === "object") return fail(it.conflict);
    await writeDay(
      deps.stateDir,
      advance(day, legal.state.phase, { to4: true, e3_deadline: null }),
    );
    await writeExec(deps, who, `${key("e3", record)} done`, true, "timeout");
    return {
      ok: true,
      phase: legal.state.phase,
      lines: ["E3 timed out: some workers are not stopped (now E4)"],
    };
  }
  const left = facts.workers.filter((w) => w.l6 !== "Stopped").map((w) => w.id);
  return { ok: true, phase: "E3", lines: [`E3 waits for: ${left.join(", ")}`] };
}

// E4: REPORT the workers not confirmed absent; their L6 state stays as it is.
async function e4(
  deps: DayDeps,
  who: StepCaller,
  day: DayState,
  record: string,
): Promise<StepOutcome> {
  const facts = await loadFacts(deps, day);
  const legal = legalPhase(facts, "e4");
  if (!legal.ok) return fail(`E4 is not legal: ${legal.reason}`);
  const it = await intent(deps, who, "e4", record, undefined, "report");
  if (typeof it === "object") return fail(it.conflict);
  const live = facts.workers.filter((w) => w.l6 !== "Stopped");
  const text = live.length
    ? `not confirmed absent (their L6 state stays, their open items go into the handoff): ${
      live.map((w) =>
        `${w.id} (${w.ad === "Idle" ? "idle" : w.ad === "Absent" ? "absent" : "working"})`
      ).join(", ")
    }`
    : "every worker is confirmed absent";
  const line = await report(deps, who, "day_end_unconfirmed", record, undefined, text);
  await writeDay(
    deps.stateDir,
    advance(day, legal.state.phase, { unconfirmed: live.map((w) => w.id) }),
  );
  await writeExec(deps, who, `${key("e4", record)} done`, true);
  return {
    ok: true,
    phase: legal.state.phase,
    lines: [line, `E4 done (now ${legal.state.phase})`],
  };
}

// E5: the usage record (L5): the current reading, `unknown` stays unknown.
async function e5(
  deps: DayDeps,
  who: StepCaller,
  day: DayState,
  record: string,
): Promise<StepOutcome> {
  const facts = await loadFacts(deps, day);
  const legal = legalPhase(facts, "e5");
  if (!legal.ok) return fail(`E5 is not legal: ${legal.reason}`);
  const it = await intent(deps, who, "e5", record, undefined, "usage");
  if (typeof it === "object") return fail(it.conflict);
  const path = `${deps.stateDir}/${USAGE_SAMPLES_FILE}`;
  let text = "";
  try {
    text = await Deno.readTextFile(path);
  } catch (e) {
    if (!(e instanceof Deno.errors.NotFound)) throw e;
  }
  const have = text.split("\n").some((l) => l.includes(`"record":"${record}"`));
  if (!have) {
    const u: UsageReading = deps.readUsage
      ? await deps.readUsage()
      : { known: false, reason: "no usage reader" };
    const rec = u.known
      ? {
        record,
        at: deps.log.now(),
        known: true,
        week_share: u.weekShare,
        five_hour_share: u.fiveHourShare,
        observed_at: u.observedAt,
      }
      : { record, at: deps.log.now(), known: false, reason: u.reason };
    await Deno.mkdir(deps.stateDir, { recursive: true });
    await Deno.writeTextFile(path, JSON.stringify(rec) + "\n", { append: true });
  }
  await writeDay(deps.stateDir, advance(day, legal.state.phase));
  await writeExec(deps, who, `${key("e5", record)} done`, true);
  return {
    ok: true,
    phase: legal.state.phase,
    lines: [`E5: the usage reading is recorded in ${USAGE_SAMPLES_FILE}`],
  };
}

// E6: the structured handoff of ALL open items; it fails closed on an item with no consumer.
async function e6(
  deps: DayDeps,
  who: StepCaller,
  day: DayState,
  record: string,
): Promise<StepOutcome> {
  const facts = await loadFacts(deps, day, { handoff: "strict" });
  // The handoff holds ALL open items: the held tasks of EVERY worker, stopped or not, confirmed
  // or not (a worker that crashed absent was marked stopped without a STOP and still holds its task).
  const unconfirmed = day.unconfirmed;
  const needHeld = [...new Set([...facts.workers.map((w) => w.id), ...unconfirmed])];
  let held: { worker: string; task: string }[] = [];
  if (needHeld.length > 0) {
    if (!deps.heldTasks) {
      return await failStep(
        deps,
        who,
        "e6",
        record,
        undefined,
        "the task store cannot be read (no beads dir): the tasks the workers hold cannot be listed",
      );
    }
    held = await deps.heldTasks(needHeld);
  }
  const gates = deps.openGates ? await deps.openGates() : [];
  const things = scanOpenThings({
    events: await deps.log.events(),
    actions: await deps.log.actions(),
    unconfirmed,
    heldTasks: held,
    openGates: gates,
    rpend: day.rpend,
  });
  const built = buildItems(things);
  if (!built.ok) {
    return await failStep(
      deps,
      who,
      "e6",
      record,
      undefined,
      `no consuming action exists for: ${
        built.unhandled.map((t) => `${t.kind} ${t.ref}`).join(", ")
      }; ` +
        "nothing was written to the handoff (an open thing is never dropped)",
    );
  }
  const legal = legalPhase({ ...facts, items: built.items.length > 0 }, "e6");
  if (!legal.ok) return fail(`E6 is not legal: ${legal.reason}`);
  const it = await intent(deps, who, "e6", record, undefined, "handoff");
  if (typeof it === "object") return fail(it.conflict);
  const merged = mergeHandoff(
    await readHandoff(deps.stateDir),
    record,
    deps.log.now(),
    built.items as HandoffItem[],
  );
  await writeHandoff(deps.stateDir, merged);
  await writeDay(
    deps.stateDir,
    advance(day, legal.state.phase, { handoff: { written: true, consumed: day.handoff.consumed } }),
  );
  await writeExec(deps, who, `${key("e6", record)} done`, true, `${merged.items.length} items`);
  return {
    ok: true,
    phase: legal.state.phase,
    lines: [`E6: handoff.json holds ${merged.items.length} item(s)`],
  };
}

// E7: disable the periodic trigger and stop the L7 collector. A pause ends here, in `Paused`: it
// leaves a short checkpoint (one REPORT) and no handoff, usage record or day end report.
async function e7(
  deps: DayDeps,
  who: StepCaller,
  day: DayState,
  record: string,
): Promise<StepOutcome> {
  const pause = day.mode === "KPause";
  // a pause writes no handoff (the model's AUX_pause_no_ho): the handoff file is not consulted
  const facts = await loadFacts(deps, day, { handoff: pause ? "none" : "strict" });
  const legal = legalPhase(facts, "e7");
  if (!legal.ok) return fail(`E7 is not legal: ${legal.reason}`);
  const it = await intent(deps, who, "e7", record, undefined, "switches");
  if (typeof it === "object") return fail(it.conflict);
  const lines: string[] = [];
  for (const sw of ["trigger", "collector"] as const) {
    const r = await disableSwitch(deps.stateDir, sw, record, deps.log.now(), deps.runHook);
    if (!r.ok) return await failStep(deps, who, "e7", record, sw, r.error);
    if (!r.already) await writeExec(deps, who, `${key("e7", record, sw)} disabled`, true, r.hook);
    lines.push(`E7: the ${sw} is disabled (hook: ${r.hook})`);
  }
  if (pause) {
    // the checkpoint: when, and which workers were not confirmed absent (they keep their L6 state)
    lines.push(
      await report(
        deps,
        who,
        "pause",
        record,
        undefined,
        `the day is paused (not ended) at ${deps.log.now()}: ${
          day.to4
            ? `E3 timed out (not confirmed absent: ${day.unconfirmed.join(", ") || "none"})`
            : "every worker stopped"
        }; no handoff, usage record or day end report was written; \`resume\` brings the workers back`,
      ),
    );
  }
  await writeDay(deps.stateDir, advance(day, legal.state.phase));
  await writeExec(deps, who, `${key("e7", record)} done`, true);
  return { ok: true, phase: legal.state.phase, lines };
}

// E8: REPORT the day end; the machine goes off.
async function e8(
  deps: DayDeps,
  who: StepCaller,
  day: DayState,
  record: string,
): Promise<StepOutcome> {
  const facts = await loadFacts(deps, day, { handoff: "strict" });
  const legal = legalPhase(facts, "e8");
  if (!legal.ok) return fail(`E8 is not legal: ${legal.reason}`);
  const it = await intent(deps, who, "e8", record, undefined, "report");
  if (typeof it === "object") return fail(it.conflict);
  const handoff = await readHandoff(deps.stateDir);
  const text =
    `the day ended: ${
      day.to4 ? "E3 timed out (some workers were not confirmed absent)" : "every worker stopped"
    }; ` +
    `handoff: ${handoff?.items.length ?? 0} item(s)`;
  const line = await report(deps, who, "day_end", record, undefined, text);
  await writeDay(deps.stateDir, advance(day, legal.state.phase, { de_done: true }));
  await writeExec(deps, who, `${key("e8", record)} done`, true);
  return { ok: true, phase: legal.state.phase, lines: [line, "E8 done: the machine is off"] };
}

/** The step the machine is at, for `baton day status` and the tick's read-only prediction. */
export function pendingStep(day: DayState): { step: DayStepName; command: string } | undefined {
  const m = /^E([1-8])$/.exec(day.phase);
  if (!m || !day.record) return undefined;
  const step = `e${m[1]}` as DayStepName;
  return { step, command: stepCommand(step, day.record) };
}
