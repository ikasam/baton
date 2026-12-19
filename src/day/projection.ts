// The projection of the runtime onto the verified port (src/core/lifecycle.ts, model
// spec/lifecycle.fsl). Pure: no I/O. The runtime DRIVES the port: before a step takes an effect it
// projects day.json plus the real facts into a `LifecycleState` and asks `applyLifecycle` whether
// the transition is legal. A refusal fails closed: nothing is written, the step is not taken.
//
// ## Where every field of the projected state comes from
//
//   phase, mode, ret, to4, de_done, ret_done, rpend   day.json
//   rde / raw                                           lifecycle.json: a record of kind day_end / away
//   trig / coll                                         trigger.json / collector.json (absent = enabled)
//   ho                                                  handoff.json has an unconsumed item
//   items                                               the open-item scan found something (E6)
//   l6[w]                                               L6 (`sessions.json`): `stopped` = Stopped,
//                                                       every other state = Active
//   ad[w]                                               L6 `stopped` = Absent (the model's invariant
//                                                       P_stopped_absent; the adapter is not asked).
//                                                       Otherwise the adapter `state`: `absent` and `exited`
//                                                       = Absent, `idle` = Idle, everything else
//                                                       (working, dialog, starting, unknown, an
//                                                       unreadable adapter) = Working: such a worker
//                                                       is never notified, stopped or marked
//   last[w]                                             L1: the session's last issued action
//                                                       (STOP day_end / away -> LStopDE / LStopAway,
//                                                       WAIT -> LWait, ROLLOVER -> LRoll, any other
//                                                       -> LCan, none -> LNone)
//   sr[w]                                               L1: that last action is a STOP <k> whose
//                                                       `input.record` is the CURRENT record id
//   turn[w]                                             L1: Acting while the session has an open
//                                                       action that is not a turn end, else AtNext
//   nt[w], tries[w], done6[w]                           day.json `workers`
//   can, held, ctx, rok, woke, chg, lop, low            not read: the operations of the day end /
//                                                       away never consult them (fixed to the
//                                                       model's init values)
//
// PR B (day start, return, rollover) adds, on the same projection:
//   flag                                                policy.json `orchestrator_midday_rollover`: only
//                                                       the exact value `allowed` is Allowed; a missing /
//                                                       malformed file or any other value is Prohibited.
//                                                       During RollingOver the flag is Allowed (the state
//                                                       it was entered under)
//   rok[w]                                              the adapter's answer to the resume being tried
//                                                       (the environment input of s6_resume)
//   ho                                                  S8: true while an item is unconsumed. The port's
//                                                       `s8_item` clears `ho` in ONE operation (a single
//                                                       boolean for the whole handoff); the runtime uses
//                                                       it as the LEGALITY check of each item (ho true,
//                                                       phase S8) and recomputes `ho` from handoff.json
//                                                       after the item (items left = ho); `s8_done` is
//                                                       legal only when no item is left.
//   s6_resume / s6_reconcile / s6_done                  per worker / forall, like the day-end operations
//
// ## N workers on the model's two slots
//
// The model has exactly two workers (`W = 0..1`); the runtime has any number. Every guard of the
// day-end operations is either on ONE worker, or a `forall` over the workers, or an `exists`:
//   - a per-worker operation (`e2_notify`, `e3_mark`, `e3_stop`) is checked on the worker's own
//     pair (the worker projected into BOTH slots);
//   - a `forall` guard (`e2_done`, `e3_complete`) is legal only if it is legal on EVERY pair of
//     workers (every ordered pair, the worker with itself included);
//   - `e3_timeout` has an `exists` guard (`not allStopped`): it is legal if it is legal on ANY
//     worker's duplicate pair;
//   - phase-only operations (`begin_*`, `e1`, `e4` ... `e8`) use the first worker's pair;
//   - with NO worker the slots hold a filler (L6 Stopped, adapter Absent), so a `forall` guard holds
//     vacuously and the `exists` guard of the timeout does not.
// The worker set is the L6 sessions of role `worker` that are not `retired` or `retiring` (the
// orchestrator is not a worker of the machine; a retired / retiring session is on its way out and
// is neither stopped nor waited for).

import {
  type Ad,
  applyLifecycle,
  type Flag,
  type L6,
  type Last,
  LIFECYCLE_INIT,
  type LifecycleAction,
  type LifecycleState,
  type Turn,
  type W,
} from "../core/lifecycle.ts";
import type { DayState } from "./state.ts";

export interface WorkerFact {
  id: string;
  l6: L6;
  ad: Ad;
  /** False when the adapter state was `unknown` / unreadable (projected as Working). */
  adapterKnown: boolean;
  last: Last;
  sr: boolean;
  turn: Turn;
  nt: boolean;
  tries: number;
  done6: boolean;
}

export interface DayFacts {
  day: DayState;
  rde: boolean;
  raw: boolean;
  trig: boolean;
  coll: boolean;
  /** The handoff has an unconsumed item. */
  ho: boolean;
  /** Open items exist for the handoff (E6). */
  items: boolean;
  /**
   * The orchestrator rollover flag as DECISIONS read it (policy.json `orchestrator_midday_rollover`;
   * missing / malformed / any other value = Prohibited). Absent = Prohibited. During RollingOver the
   * projection uses Allowed (the flag the rollover was entered under), so a flag that flips meanwhile
   * cannot make the state violate P_no_midday_rollover.
   */
  flag?: Flag;
  workers: WorkerFact[];
}

const FILLER: WorkerFact = {
  id: "",
  l6: "Stopped",
  ad: "Absent",
  adapterKnown: true,
  last: "LNone",
  sr: false,
  turn: "AtNext",
  nt: false,
  tries: 0,
  done6: true, // vacuous for `s6_done`: with no worker there is nothing S6 has not finished with
};

function put(s: LifecycleState, w: W, f: WorkerFact): void {
  s.l6[w] = f.l6;
  s.ad[w] = f.ad;
  s.turn[w] = f.turn;
  s.last[w] = f.last;
  s.nt[w] = f.nt;
  s.sr[w] = f.sr;
  s.tries[w] = f.tries;
  s.done6[w] = f.done6;
}

/** The projected port state with worker `a` in slot 0 and `b` in slot 1. */
export function projectPair(
  f: DayFacts,
  a: WorkerFact,
  b: WorkerFact,
  /** The adapter's answer to the next resume (S6): the model's environment input `rok`. */
  rok = true,
): LifecycleState {
  const s: LifecycleState = structuredClone(LIFECYCLE_INIT);
  s.flag = f.day.phase === "RollingOver" ? "Allowed" : f.flag ?? "Prohibited";
  s.rok = { 0: rok, 1: rok };
  s.phase = f.day.phase;
  s.mode = f.day.mode;
  s.ret = f.day.ret;
  s.to4 = f.day.to4;
  s.de_done = f.day.de_done;
  s.ret_done = f.day.ret_done;
  s.rpend = f.day.rpend;
  s.rde = f.rde;
  s.raw = f.raw;
  s.trig = f.trig;
  s.coll = f.coll;
  s.ho = f.ho;
  s.items = f.items;
  put(s, 0, a);
  put(s, 1, b);
  return s;
}

export type Legal = { ok: true; state: LifecycleState } | { ok: false; reason: string };

type WorkerOp = "e2_notify" | "e3_mark" | "e3_stop" | "s6_resume" | "s6_reconcile";
type AllOp = "e2_done" | "e3_complete" | "s6_done";
type PhaseOp =
  | "begin_day_end"
  | "begin_away"
  | "begin_pause"
  | "begin_return"
  | "begin_resume"
  | "start"
  | "e1"
  | "e4"
  | "e5"
  | "e6"
  | "e7"
  | "e8"
  | "s1"
  | "s2"
  | "s3"
  | "s4"
  | "s5"
  | "s7"
  | "s8_item"
  | "s8_done"
  | "s9"
  | "s10"
  | "orch_threshold"
  | "orch_rollover_done";

const act = (name: LifecycleAction["name"], w?: W): LifecycleAction =>
  ({ name, params: w === undefined ? {} : { w } }) as LifecycleAction;

/** A per-worker operation, checked on the worker's own (duplicated) pair. */
export function legalWorker(f: DayFacts, op: WorkerOp, id: string, rok = true): Legal {
  const w = f.workers.find((x) => x.id === id);
  if (!w) return { ok: false, reason: `${op}: ${id} is not a worker of the machine` };
  return applyLifecycle(projectPair(f, w, w, rok), act(op, 0));
}

/** A `forall` guard: legal on every pair of workers (a filler with none). */
export function legalAll(f: DayFacts, op: AllOp): Legal {
  const ws = f.workers.length ? f.workers : [FILLER];
  let first: Legal | undefined;
  for (const a of ws) {
    for (const b of ws) {
      const r = applyLifecycle(projectPair(f, a, b), act(op));
      if (!r.ok) return r;
      first ??= r;
    }
  }
  return first!;
}

/** `e3_timeout`: its guard is `exists`; legal if legal on any worker's duplicate pair. */
export function legalTimeout(f: DayFacts): Legal {
  let last: Legal = { ok: false, reason: "e3_timeout: no worker is left to wait for" };
  for (const w of f.workers) {
    const r = applyLifecycle(projectPair(f, w, w), act("e3_timeout"));
    if (r.ok) return r;
    last = r;
  }
  return last;
}

/** An operation without a worker guard: the first worker's (or the filler's) pair. */
export function legalPhase(f: DayFacts, op: PhaseOp): Legal {
  const w = f.workers[0] ?? FILLER;
  return applyLifecycle(projectPair(f, w, w), act(op));
}

/** `allStopped` over the real workers (the guard of e3_complete / the opposite of the timeout's). */
export const allStopped = (f: DayFacts): boolean => f.workers.every((w) => w.l6 === "Stopped");
