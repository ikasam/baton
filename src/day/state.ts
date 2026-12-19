// The day-machine record: `<state dir>/day.json` (spec Appendix A; model spec/lifecycle.fsl).
//
//   { version: 1, phase, mode, ret, record, begun_at, e3_deadline, to4, de_done, ret_done, rpend,
//     workers: { <session>: { nt, tries, done6 } }, unconfirmed: [<session>], handoff: {...} }
//
// `phase` uses the port's names (src/core/lifecycle.ts: Running, E1..E8, Away, Off, ...). A MISSING
// file is `Running` (legacy: every flow and test that never starts the machine keeps working). A
// file that exists but cannot be read or does not parse is an ERROR (`DayStateError`): the callers
// degrade to a WAIT with the reason (the orchestrator) or refuse the step (a step command); a
// corrupt file is never silently read as `Running`.
//
// Written atomically (temp file + rename), under the ONE gate lock like every other command that
// writes state (src/request/gate_flow.ts `underGateLock`). Per worker the model's `nt` (notified
// by E2 of this record instance), `tries` and `done6` (S6, PR B) are kept here; `sr` ("got STOP <k>
// under this record instance") is NOT stored: it is derived from L1 (the worker's last action and
// its `input.record`), which is the evidence the model's `sr` stands for.

import { type Kind, type Phase, PHASES } from "../core/lifecycle.ts";

export const DAY_FILE = "day.json";

export class DayStateError extends Error {}

export interface DayWorker {
  /** Notified by E2 of the current record instance. */
  nt: boolean;
  /** Failed resumes in the current S6 (PR B). */
  tries: number;
  /** S6 has finished with this worker (PR B). */
  done6: boolean;
}

export interface DayState {
  version: 1;
  phase: Phase;
  mode: Kind;
  ret: boolean;
  /** The record instance of the shutdown in progress (minted at begin, written by E1). */
  record: string | null;
  begun_at: string | null;
  /** E3 deadline (ISO): set once when E2 completes; never recomputed on a retry. */
  e3_deadline: string | null;
  to4: boolean;
  de_done: boolean;
  ret_done: boolean;
  /** Orchestrator rollover pending for the next day start (S7). */
  rpend: boolean;
  /**
   * The orchestrator session that began the current day start / return / rollover (the
   * "successor" of S7: the session that runs the steps). null before any of them ran.
   */
  orch: string | null;
  /** The record instance of the shutdown the current day start / return follows (S2 releases it). */
  prev_record: string | null;
  workers: Record<string, DayWorker>;
  /** The workers E4 reported as not confirmed absent: their open items go into the handoff. */
  unconfirmed: string[];
  /** The handoff cursor: `written` is set by E6; `consumed` counts items S8 consumed (PR B). */
  handoff: { written: boolean; consumed: number };
  /**
   * The last attempt of the step the machine is at failed (set by the failing run, cleared when the
   * machine advances). The orchestrator then WAITS instead of RUNning the same step in a loop, and
   * `tick` retries the step (spec Appendix A: "the next `tick` retries from it").
   */
  failed: { step: string; record: string; reason: string } | null;
}

/** A fresh state dir: no machine has run, the orchestrator is `running`. */
export function defaultDay(): DayState {
  return {
    version: 1,
    phase: "Running",
    mode: "KNone",
    ret: false,
    record: null,
    begun_at: null,
    e3_deadline: null,
    to4: false,
    de_done: false,
    ret_done: false,
    rpend: false,
    orch: null,
    prev_record: null,
    workers: {},
    unconfirmed: [],
    handoff: { written: false, consumed: 0 },
    failed: null,
  };
}

const KINDS: readonly Kind[] = ["KNone", "KDayEnd", "KAway", "KPause"];

/** Parse and validate the text of day.json; throws DayStateError. */
export function parseDay(text: string): DayState {
  let o: unknown;
  try {
    o = JSON.parse(text);
  } catch {
    throw new DayStateError("day.json is not valid JSON");
  }
  if (typeof o !== "object" || o === null || Array.isArray(o)) {
    throw new DayStateError("day.json is not an object");
  }
  const r = o as Record<string, unknown>;
  if (r.version !== 1) throw new DayStateError("day.json: unknown version");
  if (!PHASES.includes(r.phase as Phase)) {
    throw new DayStateError(`day.json: unknown phase ${JSON.stringify(r.phase)}`);
  }
  if (!KINDS.includes(r.mode as Kind)) {
    throw new DayStateError(`day.json: unknown mode ${JSON.stringify(r.mode)}`);
  }
  const bool = (k: string) => {
    if (typeof r[k] !== "boolean") throw new DayStateError(`day.json: ${k} must be a boolean`);
    return r[k] as boolean;
  };
  const strOrNull = (k: string) => {
    if (r[k] !== null && typeof r[k] !== "string") {
      throw new DayStateError(`day.json: ${k} must be a string or null`);
    }
    return r[k] as string | null;
  };
  const workers: Record<string, DayWorker> = {};
  if (typeof r.workers !== "object" || r.workers === null || Array.isArray(r.workers)) {
    throw new DayStateError("day.json: workers must be an object");
  }
  for (const [id, w] of Object.entries(r.workers as Record<string, unknown>)) {
    const x = w as Record<string, unknown> | null;
    if (
      !x || typeof x.nt !== "boolean" || typeof x.done6 !== "boolean" ||
      typeof x.tries !== "number"
    ) throw new DayStateError(`day.json: bad worker entry ${id}`);
    workers[id] = { nt: x.nt, tries: x.tries, done6: x.done6 };
  }
  if (!Array.isArray(r.unconfirmed) || r.unconfirmed.some((u) => typeof u !== "string")) {
    throw new DayStateError("day.json: unconfirmed must be a list of session ids");
  }
  const h = r.handoff as Record<string, unknown> | null;
  if (!h || typeof h.written !== "boolean" || typeof h.consumed !== "number") {
    throw new DayStateError("day.json: bad handoff cursor");
  }
  const f = r.failed as Record<string, unknown> | null | undefined;
  if (
    f !== null && f !== undefined &&
    (typeof f !== "object" || typeof f.step !== "string" || typeof f.record !== "string" ||
      typeof f.reason !== "string")
  ) throw new DayStateError("day.json: bad failed marker");
  return {
    version: 1,
    phase: r.phase as Phase,
    mode: r.mode as Kind,
    ret: bool("ret"),
    record: strOrNull("record"),
    begun_at: strOrNull("begun_at"),
    e3_deadline: strOrNull("e3_deadline"),
    to4: bool("to4"),
    de_done: bool("de_done"),
    ret_done: bool("ret_done"),
    rpend: bool("rpend"),
    // (fields added by PR B: a day.json written by PR A has neither)
    orch: r.orch === undefined ? null : strOrNull("orch"),
    prev_record: r.prev_record === undefined ? null : strOrNull("prev_record"),
    workers,
    unconfirmed: r.unconfirmed as string[],
    handoff: { written: h.written, consumed: h.consumed },
    failed: f
      ? { step: f.step as string, record: f.record as string, reason: f.reason as string }
      : null,
  };
}

/** Read day.json: a missing file is `Running`; anything unreadable throws DayStateError. */
export async function readDay(stateDir: string): Promise<DayState> {
  let text: string;
  try {
    text = await Deno.readTextFile(`${stateDir}/${DAY_FILE}`);
  } catch (e) {
    if (e instanceof Deno.errors.NotFound) return defaultDay();
    throw new DayStateError(
      `day.json unreadable: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
  return parseDay(text);
}

/** Replace day.json atomically. */
export async function writeDay(stateDir: string, day: DayState): Promise<void> {
  const path = `${stateDir}/${DAY_FILE}`;
  await Deno.mkdir(stateDir, { recursive: true });
  const tmp = `${path}.${crypto.randomUUID()}.tmp`;
  try {
    await Deno.writeTextFile(tmp, JSON.stringify(day, null, 2) + "\n", { createNew: true });
    await Deno.rename(tmp, path);
  } catch (e) {
    try {
      await Deno.remove(tmp);
    } catch { /* nothing to clean */ }
    throw e;
  }
}

/** The steps the orchestrator RUNs (E3 is the tick's: the orchestrator waits). */
export const RUN_STEPS = ["e1", "e2", "e4", "e5", "e6", "e7", "e8"] as const;
export type DayStepName = typeof RUN_STEPS[number] | "e3";

/**
 * The day start / return steps (PR B): `s1` .. `s10`; `rollover` is the allowed mid-day
 * orchestrator rollover (phase RollingOver).
 */
export const START_STEPS = [
  "s1",
  "s2",
  "s3",
  "s4",
  "s5",
  "s6",
  "s7",
  "s8",
  "s9",
  "s10",
] as const;
export type StartStepName = typeof START_STEPS[number] | "rollover";

/** What the orchestrator's decide() sees of the day machine. */
export type DayView =
  | { kind: "idle" }
  | { kind: "step"; step: DayStepName | StartStepName; record: string; command: string }
  /** The allowed orchestrator rollover (phase RollingOver): a ROLLOVER action, not a RUN. */
  | { kind: "rollover"; record: string; command: string }
  | { kind: "wait"; source: string; step?: DayStepName | StartStepName }
  | { kind: "unreadable"; reason: string };

export const stepCommand = (step: DayStepName | StartStepName, record: string) =>
  `baton day ${step} --record ${record}`;

/** What the printed command of the machine's step is aimed at (S8: the next unconsumed item). */
export interface ViewHint {
  /** The next unconsumed handoff item (S8), or undefined when none is left / none was read. */
  item?: string;
  /** The handoff could not be read at S8 (the view waits; nothing is consumed). */
  handoffUnreadable?: string;
}

/** An item id that can be printed into a command line as it is. */
export const SAFE_ITEM = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;

/**
 * The orchestrator's view of a day state. `Running`, `Away` and `Off` are no step (the decisions are
 * the ordinary ones: the stop, the rule review, ...). E3 is a WAIT that names the step (the tick
 * drives it, spec Appendix A E3). A phase this build does not run (the day start and return steps,
 * PR B: the S-steps and RollingOver are views above) is a WAIT too, never a silent `running`.
 */
export function dayView(day: DayState, hint: ViewHint = {}): DayView {
  const p = day.phase;
  if (p === "Running" || p === "Away" || p === "Paused" || p === "Off") return { kind: "idle" };
  if (p === "RollingOver") {
    if (!day.record) return { kind: "wait", source: "day:rollover:no_record" };
    if (day.failed && day.failed.record === day.record && day.failed.step === "rollover") {
      return { kind: "wait", source: "day:rollover:failed", step: "rollover" };
    }
    return { kind: "rollover", record: day.record, command: stepCommand("rollover", day.record) };
  }
  const sm = /^S(10|[1-9])$/.exec(p);
  if (sm) {
    const step = `s${sm[1]}` as StartStepName;
    if (!day.record) return { kind: "wait", source: `day:${step}:no_record` };
    if (day.failed && day.failed.record === day.record && day.failed.step === step) {
      return { kind: "wait", source: `day:${step}:failed`, step };
    }
    if (step === "s8") {
      if (hint.handoffUnreadable !== undefined) {
        return { kind: "wait", source: "day:s8:handoff_unreadable", step };
      }
      if (hint.item !== undefined) {
        return {
          kind: "step",
          step,
          record: day.record,
          command: `${stepCommand(step, day.record)} --item ${hint.item}`,
        };
      }
    }
    return { kind: "step", step, record: day.record, command: stepCommand(step, day.record) };
  }
  const m = /^E([1-8])$/.exec(p);
  if (!m) return { kind: "wait", source: `day:${p.toLowerCase()}` };
  const step = `e${m[1]}` as DayStepName;
  if (!day.record) return { kind: "wait", source: `day:${step}:no_record` };
  if (step === "e3") return { kind: "wait", source: "day:e3", step };
  // the last attempt failed (and was REPORTed): wait, `tick` retries it, no loop of RUNs
  if (day.failed && day.failed.record === day.record && day.failed.step === step) {
    return { kind: "wait", source: `day:${step}:failed`, step };
  }
  return { kind: "step", step, record: day.record, command: stepCommand(step, day.record) };
}

/** The part of the day machine in the orchestrator's input snapshot (R14); undefined = nothing. */
export function dayInput(day: DayState): unknown {
  if (day.phase === "Running" && day.record === null) return undefined;
  // Progress inside S6 (per worker) and S8 (items consumed) changes what the next step does, so it
  // is part of the snapshot: the second `RUN day:s6` is not an empty wake-up.
  const progress = day.phase === "S6"
    ? { s6: Object.entries(day.workers).sort().map(([id, w]) => [id, w.tries, w.done6]) }
    : day.phase === "S8"
    ? { s8: day.handoff.consumed }
    : {};
  return {
    phase: day.phase,
    mode: day.mode,
    record: day.record,
    ...(day.failed ? { failed: day.failed.step } : {}),
    ...progress,
  };
}
