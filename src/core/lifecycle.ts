// Orchestrator day start / day end / away / return / pause / resume with two worker sessions, ported 1:1 from
// spec/lifecycle.fsl (spec Appendix A, §3.2 decide() step 0 and the rollover predicate, §3.1 tick
// / notify): same enum values, field names and action names. Pure; the replay conformance test
// (depth-1 fixture), the witness replay and the seeded random walk check it against the model.
//
// Simultaneous assignment: like FSL, every right-hand side reads the OLD state (`s`); the new
// state (`n`) is written only. The task-store inputs (`can`, `held`, `ctx`), the adapter's
// answers (`rok`, `items`) and the failures (`crash`, `e3_timeout`, `orch_dies`) are INPUT
// operations: the environment performs them, the port only applies them.
//
// There are 44 operations (the model's `LOp` enum has 45 values: `ONone` is the init value).

export type Phase =
  | "Off"
  | "S1"
  | "S2"
  | "S3"
  | "S4"
  | "S5"
  | "S6"
  | "S7"
  | "S8"
  | "S9"
  | "S10"
  | "Running"
  | "RollingOver"
  | "E1"
  | "E2"
  | "E3"
  | "E4"
  | "E5"
  | "E6"
  | "E7"
  | "E8"
  | "Away"
  | "Paused";
export const PHASES: readonly Phase[] = [
  "Off",
  "S1",
  "S2",
  "S3",
  "S4",
  "S5",
  "S6",
  "S7",
  "S8",
  "S9",
  "S10",
  "Running",
  "RollingOver",
  "E1",
  "E2",
  "E3",
  "E4",
  "E5",
  "E6",
  "E7",
  "E8",
  "Away",
  "Paused",
];
export type Kind = "KNone" | "KDayEnd" | "KAway" | "KPause";
export type Flag = "Prohibited" | "Allowed";
export const FLAGS: readonly Flag[] = ["Prohibited", "Allowed"];
export type L6 = "Active" | "Stopped";
export type Ad = "Absent" | "Idle" | "Working";
export type Turn = "AtNext" | "Acting";
export type Ctx = "Unknown" | "Far" | "Near";
export const CTXS: readonly Ctx[] = ["Unknown", "Far", "Near"];
export type Last = "LNone" | "LCan" | "LWait" | "LStopDE" | "LStopAway" | "LRoll";
export type Dec = "DStopDE" | "DStopAway" | "DCan" | "DRoll" | "DWait";
export type LOp =
  | "ONone"
  | "OEnvAnswers"
  | "OEnv"
  | "OCrash"
  | "OOrchDies"
  | "OTickNotify"
  | "ONextCan"
  | "ONextWait"
  | "ONextStop"
  | "ONextRoll"
  | "ODone"
  | "OBeginDayEnd"
  | "OBeginAway"
  | "OBeginPause"
  | "OE1"
  | "OE2Notify"
  | "OE2Done"
  | "OE3Mark"
  | "OE3Stop"
  | "OE3Complete"
  | "OE3Timeout"
  | "OE4"
  | "OE5"
  | "OE6"
  | "OE7"
  | "OE8"
  | "OStart"
  | "OBeginReturn"
  | "OBeginResume"
  | "OS1"
  | "OS2"
  | "OS3"
  | "OS4"
  | "OS5"
  | "OS6Resume"
  | "OS6Reconcile"
  | "OS6Done"
  | "OS7"
  | "OS8Item"
  | "OS8Done"
  | "OS9"
  | "OS10"
  | "OSetFlag"
  | "OOrchThreshold"
  | "OOrchRolloverDone";

export type W = 0 | 1;
export const WORKERS: readonly W[] = [0, 1];
export type PerW<T> = Record<W, T>;

export interface LifecycleState {
  phase: Phase;
  /** Lifecycle record of kind day_end is active. */
  rde: boolean;
  /** Lifecycle record of kind away is active (a pause writes it too). */
  raw: boolean;
  /** Kind of the shutdown in progress. */
  mode: Kind;
  /** The current S2-S6 sequence is a return (or a resume). */
  ret: boolean;
  /** The periodic trigger for tick is enabled. */
  trig: boolean;
  /** The L7 telemetry collector runs. */
  coll: boolean;
  /** orchestrator_midday_rollover. */
  flag: Flag;
  /** Orchestrator rollover pending for the next day start (S7). */
  rpend: boolean;
  /** The structured handoff has unconsumed items. */
  ho: boolean;
  l6: PerW<L6>;
  ad: PerW<Ad>;
  turn: PerW<Turn>;
  last: PerW<Last>;
  can: PerW<boolean>;
  held: PerW<boolean>;
  ctx: PerW<Ctx>;
  /** Notified by E2 of the current shutdown. */
  nt: PerW<boolean>;
  /** Got STOP <k> under the current record instance. */
  sr: PerW<boolean>;
  /** Failed resumes in the current S6 (0..3). */
  tries: PerW<number>;
  /** S6 has finished with this worker. */
  done6: PerW<boolean>;
  /** Ghost: a notify started its turn and it has not run `next` yet. */
  woke: PerW<boolean>;
  /** Ghost: its decide() inputs changed since that notify. */
  chg: PerW<boolean>;
  /** Ghost: the operation that produced this state. */
  lop: LOp;
  /** Ghost: the worker that operation acted on. */
  low: W;
  to4: boolean;
  de_done: boolean;
  ret_done: boolean;
  /** Environment: the next adapter resume of the worker succeeds. */
  rok: PerW<boolean>;
  /** Environment: the day end has open items for the handoff. */
  items: boolean;
}

const both = <T>(v: T): PerW<T> => ({ 0: v, 1: v });

/** The init block of the model. */
export const LIFECYCLE_INIT: LifecycleState = {
  phase: "Running",
  rde: false,
  raw: false,
  mode: "KNone",
  ret: false,
  trig: true,
  coll: true,
  flag: "Prohibited",
  rpend: false,
  ho: false,
  l6: both<L6>("Active"),
  ad: both<Ad>("Idle"),
  turn: both<Turn>("AtNext"),
  last: both<Last>("LNone"),
  can: both(false),
  held: both(false),
  ctx: both<Ctx>("Unknown"),
  nt: both(false),
  sr: both(false),
  tries: both(0),
  done6: both(false),
  woke: both(false),
  chg: both(false),
  lop: "ONone",
  low: 0,
  to4: false,
  de_done: false,
  ret_done: false,
  rok: both(true),
  items: false,
};

export type LifecycleAction =
  | { name: "env"; params: { w: W; c: boolean; h: boolean; x: Ctx } }
  | { name: "env_answers"; params: { w: W; r: boolean; it: boolean } }
  | { name: "set_flag"; params: { f: Flag } }
  | {
    name:
      | "crash"
      | "tick_notify"
      | "next_can"
      | "next_wait"
      | "next_stop"
      | "next_roll"
      | "done"
      | "e2_notify"
      | "e3_mark"
      | "e3_stop"
      | "s6_resume"
      | "s6_reconcile";
    params: { w: W };
  }
  | {
    name:
      | "orch_dies"
      | "begin_day_end"
      | "begin_away"
      | "begin_pause"
      | "e1"
      | "e2_done"
      | "e3_complete"
      | "e3_timeout"
      | "e4"
      | "e5"
      | "e6"
      | "e7"
      | "e8"
      | "start"
      | "begin_return"
      | "begin_resume"
      | "s1"
      | "s2"
      | "s3"
      | "s4"
      | "s5"
      | "s6_done"
      | "s7"
      | "s8_item"
      | "s8_done"
      | "s9"
      | "s10"
      | "orch_threshold"
      | "orch_rollover_done";
    params: Record<string, never>;
  };

export type LifecycleResult =
  | { ok: true; state: LifecycleState }
  | { ok: false; reason: string };

/** All 44 operation names, in the model's declaration order. */
export const LIFECYCLE_ACTIONS: readonly LifecycleAction["name"][] = [
  "env",
  "crash",
  "orch_dies",
  "env_answers",
  "tick_notify",
  "next_can",
  "next_wait",
  "next_stop",
  "next_roll",
  "done",
  "begin_day_end",
  "begin_away",
  "begin_pause",
  "e1",
  "e2_notify",
  "e2_done",
  "e3_mark",
  "e3_stop",
  "e3_complete",
  "e3_timeout",
  "e4",
  "e5",
  "e6",
  "e7",
  "e8",
  "start",
  "begin_return",
  "begin_resume",
  "s1",
  "s2",
  "s3",
  "s4",
  "s5",
  "s6_resume",
  "s6_reconcile",
  "s6_done",
  "s7",
  "s8_item",
  "s8_done",
  "s9",
  "s10",
  "set_flag",
  "orch_threshold",
  "orch_rollover_done",
];

// ---- definitions ----

/** Worker decide() in the order of spec 3.2: step 0 the stop record, 1 CAN, 2 near, 3 nothing held, 4 WAIT. */
export function dec(s: LifecycleState, w: W): Dec {
  if (s.rde) return "DStopDE";
  if (s.raw) return "DStopAway";
  if (s.can[w]) return "DCan";
  if (s.ctx[w] === "Near") return "DRoll";
  if (!s.held[w]) return "DRoll";
  return "DWait";
}
export function actionable(s: LifecycleState, w: W): boolean {
  const d = dec(s, w);
  return d === "DCan" || d === "DRoll";
}
export const anyRec = (s: LifecycleState): boolean => s.rde || s.raw;
export function stopk(s: LifecycleState, w: W): boolean {
  return (s.rde && s.last[w] === "LStopDE") || (s.raw && s.last[w] === "LStopAway");
}
const allStopped = (s: LifecycleState): boolean => WORKERS.every((w) => s.l6[w] === "Stopped");
const inE58 = (p: Phase) => p === "E5" || p === "E6" || p === "E7" || p === "E8";
const inS710 = (p: Phase) => p === "S7" || p === "S8" || p === "S9" || p === "S10";
const inS26 = (p: Phase) => p === "S2" || p === "S3" || p === "S4" || p === "S5" || p === "S6";
const inE27 = (p: Phase) =>
  p === "E2" || p === "E3" || p === "E4" || p === "E5" || p === "E6" || p === "E7";

/** The phase edges of Appendix A and 3.2 (written from the tables, as the model does). */
export function edge(p: Phase, q: Phase): boolean {
  return p === q ||
    ((p === "Running" || p === "Away") && q === "E1") ||
    (p === "Running" && q === "RollingOver") || (p === "RollingOver" && q === "Running") ||
    (p === "E1" && q === "E2") || (p === "E2" && q === "E3") ||
    (p === "E3" && (q === "E4" || q === "E5" || q === "Away" || q === "E7")) ||
    (p === "E4" && (q === "E5" || q === "Away" || q === "E7")) ||
    (p === "E5" && q === "E6") || (p === "E6" && q === "E7") ||
    (p === "E7" && (q === "E8" || q === "Paused")) ||
    (p === "E8" && q === "Off") ||
    (inE27(p) && q === "Off") ||
    ((p === "Off" || p === "Paused") && q === "S1") ||
    ((p === "Away" || p === "Paused") && q === "S2") ||
    (p === "S1" && q === "S2") || (p === "S2" && q === "S3") || (p === "S3" && q === "S4") ||
    (p === "S4" && q === "S5") || (p === "S5" && q === "S6") ||
    (p === "S6" && (q === "S7" || q === "Running" || q === "S9")) ||
    (p === "S7" && q === "S8") || (p === "S8" && q === "S9") || (p === "S9" && q === "S10") ||
    (p === "S10" && q === "Running");
}

export function cloneLifecycle(s: LifecycleState): LifecycleState {
  return {
    ...s,
    l6: { ...s.l6 },
    ad: { ...s.ad },
    turn: { ...s.turn },
    last: { ...s.last },
    can: { ...s.can },
    held: { ...s.held },
    ctx: { ...s.ctx },
    nt: { ...s.nt },
    sr: { ...s.sr },
    tries: { ...s.tries },
    done6: { ...s.done6 },
    woke: { ...s.woke },
    chg: { ...s.chg },
    rok: { ...s.rok },
  };
}

/** Apply one action. `ok: false` is the model's `requires` failing (the state does not change). */
export function applyLifecycle(s: LifecycleState, a: LifecycleAction): LifecycleResult {
  const n = cloneLifecycle(s);
  const refuse = (why: string): LifecycleResult => ({
    ok: false,
    reason: `${a.name}: ${why} (phase ${s.phase})`,
  });
  const done = (op: LOp, w?: W): LifecycleResult => {
    n.lop = op;
    if (w !== undefined) n.low = w;
    return { ok: true, state: n };
  };
  const wp = (): W => (a.params as { w: W }).w;
  switch (a.name) {
    // ---- environment (never fair) ----
    case "env": {
      const { w, c, h, x } = a.params;
      n.can[w] = c;
      n.held[w] = h;
      n.ctx[w] = x;
      n.chg[w] = s.chg[w] || c !== s.can[w] || h !== s.held[w] || x !== s.ctx[w];
      return done("OEnv", w);
    }
    case "crash": {
      const w = wp();
      if (s.ad[w] === "Absent") return refuse("already absent");
      n.ad[w] = "Absent";
      n.woke[w] = false;
      return done("OCrash", w);
    }
    case "orch_dies":
      if (!inE27(s.phase)) return refuse("needs E2..E7");
      n.phase = "Off";
      return done("OOrchDies");
    case "env_answers": {
      const { w, r, it } = a.params;
      n.rok[w] = r;
      n.items = it;
      return done("OEnvAnswers", w);
    }
    // ---- worker turn ----
    case "tick_notify": {
      const w = wp();
      if (!s.trig) return refuse("trigger off");
      if (!(s.l6[w] === "Active" && s.ad[w] === "Idle")) return refuse("needs active idle");
      if (!actionable(s, w)) return refuse("not actionable");
      n.ad[w] = "Working";
      n.turn[w] = "AtNext";
      n.woke[w] = true;
      n.chg[w] = false;
      return done("OTickNotify", w);
    }
    case "next_can":
    case "next_wait":
    case "next_stop":
    case "next_roll": {
      const w = wp();
      if (!(s.l6[w] === "Active" && s.ad[w] === "Working" && s.turn[w] === "AtNext")) {
        return refuse("needs an active working worker at next");
      }
      const d = dec(s, w);
      if (a.name === "next_can") {
        if (d !== "DCan") return refuse("decide() is not CAN");
        n.turn[w] = "Acting";
        n.last[w] = "LCan";
        n.woke[w] = false;
        return done("ONextCan", w);
      }
      if (a.name === "next_wait") {
        if (d !== "DWait") return refuse("decide() is not WAIT");
        n.ad[w] = "Idle";
        n.last[w] = "LWait";
        n.woke[w] = false;
        return done("ONextWait", w);
      }
      if (a.name === "next_stop") {
        if (d !== "DStopDE" && d !== "DStopAway") return refuse("decide() is not STOP");
        n.ad[w] = "Idle";
        n.last[w] = d === "DStopDE" ? "LStopDE" : "LStopAway";
        n.sr[w] = true;
        n.woke[w] = false;
        return done("ONextStop", w);
      }
      if (d !== "DRoll") return refuse("decide() is not ROLLOVER");
      n.ad[w] = "Idle";
      n.last[w] = "LRoll";
      n.ctx[w] = "Unknown";
      n.woke[w] = false;
      return done("ONextRoll", w);
    }
    case "done": {
      const w = wp();
      if (!(s.ad[w] === "Working" && s.turn[w] === "Acting")) return refuse("needs acting");
      n.turn[w] = "AtNext";
      return done("ODone", w);
    }
    // ---- day end (E1-E8), away ----
    case "begin_day_end":
      if (!(s.phase === "Running" || s.phase === "Away")) return refuse("needs Running or Away");
      n.phase = "E1";
      n.mode = "KDayEnd";
      n.ret = false;
      return done("OBeginDayEnd");
    case "begin_away":
      if (s.phase !== "Running") return refuse("needs Running");
      n.phase = "E1";
      n.mode = "KAway";
      n.ret = false;
      return done("OBeginAway");
    case "begin_pause":
      if (s.phase !== "Running") return refuse("needs Running");
      n.phase = "E1";
      n.mode = "KPause";
      n.ret = false;
      return done("OBeginPause");
    case "e1":
      if (s.phase !== "E1") return refuse("needs E1");
      n.phase = "E2";
      n.rde = s.mode === "KDayEnd";
      n.raw = s.mode === "KAway" || s.mode === "KPause";
      for (const w of WORKERS) {
        n.nt[w] = false;
        n.chg[w] = true;
        n.sr[w] = false;
      }
      return done("OE1");
    case "e2_notify": {
      const w = wp();
      if (s.phase !== "E2") return refuse("needs E2");
      if (!(s.l6[w] === "Active" && s.ad[w] === "Idle" && !s.nt[w])) {
        return refuse("needs active idle, not notified");
      }
      if (s.sr[w]) return refuse("already got STOP under this record");
      n.nt[w] = true;
      n.ad[w] = "Working";
      n.turn[w] = "AtNext";
      n.woke[w] = true;
      n.chg[w] = false;
      return done("OE2Notify", w);
    }
    case "e2_done":
      if (s.phase !== "E2") return refuse("needs E2");
      if (!WORKERS.every((w) => s.ad[w] !== "Idle" || s.nt[w] || s.sr[w])) {
        return refuse("an idle worker is not yet notified");
      }
      n.phase = "E3";
      return done("OE2Done");
    case "e3_mark": {
      const w = wp();
      if (s.phase !== "E3") return refuse("needs E3");
      if (!(s.l6[w] === "Active" && s.ad[w] === "Absent")) return refuse("needs active absent");
      n.l6[w] = "Stopped";
      return done("OE3Mark", w);
    }
    case "e3_stop": {
      const w = wp();
      if (s.phase !== "E3") return refuse("needs E3");
      if (!(s.l6[w] === "Active" && s.ad[w] === "Idle" && stopk(s, w))) {
        return refuse("needs active idle with STOP <k>");
      }
      n.ad[w] = "Absent";
      return done("OE3Stop", w);
    }
    case "e3_complete":
      if (s.phase !== "E3") return refuse("needs E3");
      if (!allStopped(s)) return refuse("a worker is not stopped");
      n.phase = s.mode === "KAway" ? "Away" : s.mode === "KPause" ? "E7" : "E5";
      return done("OE3Complete");
    case "e3_timeout":
      if (s.phase !== "E3") return refuse("needs E3");
      if (allStopped(s)) return refuse("all stopped");
      n.phase = "E4";
      n.to4 = true;
      return done("OE3Timeout");
    case "e4":
      if (s.phase !== "E4") return refuse("needs E4");
      n.phase = s.mode === "KAway" ? "Away" : s.mode === "KPause" ? "E7" : "E5";
      return done("OE4");
    case "e5":
      if (s.phase !== "E5") return refuse("needs E5");
      n.phase = "E6";
      return done("OE5");
    case "e6":
      if (s.phase !== "E6") return refuse("needs E6");
      n.phase = "E7";
      n.ho = s.ho || s.items;
      return done("OE6");
    case "e7":
      if (s.phase !== "E7") return refuse("needs E7");
      n.phase = s.mode === "KPause" ? "Paused" : "E8";
      n.trig = false;
      n.coll = false;
      return done("OE7");
    case "e8":
      if (s.phase !== "E8") return refuse("needs E8");
      n.phase = "Off";
      n.de_done = true;
      return done("OE8");
    // ---- day start (S1-S10), return ----
    case "start":
      if (!(s.phase === "Off" || s.phase === "Paused")) return refuse("needs Off or Paused");
      n.phase = "S1";
      n.ret = false;
      return done("OStart");
    case "begin_return":
      if (s.phase !== "Away") return refuse("needs Away");
      n.phase = "S2";
      n.ret = true;
      return done("OBeginReturn");
    case "begin_resume":
      if (s.phase !== "Paused") return refuse("needs Paused");
      n.phase = "S2";
      n.ret = true;
      return done("OBeginResume");
    case "s1":
      if (s.phase !== "S1") return refuse("needs S1");
      n.phase = "S2";
      return done("OS1");
    case "s2":
      if (s.phase !== "S2") return refuse("needs S2");
      n.phase = "S3";
      n.rde = false;
      n.raw = false;
      for (const w of WORKERS) {
        n.tries[w] = 0;
        n.done6[w] = false;
        n.chg[w] = true;
        n.sr[w] = false;
      }
      return done("OS2");
    case "s3":
      if (s.phase !== "S3") return refuse("needs S3");
      n.phase = "S4";
      return done("OS3");
    case "s4":
      if (s.phase !== "S4") return refuse("needs S4");
      n.phase = "S5";
      return done("OS4");
    case "s5":
      if (s.phase !== "S5") return refuse("needs S5");
      n.phase = "S6";
      return done("OS5");
    case "s6_resume": {
      const w = wp();
      if (s.phase !== "S6") return refuse("needs S6");
      if (!(s.l6[w] === "Stopped" && !s.done6[w])) return refuse("needs stopped, not done");
      const ok = s.rok[w];
      n.l6[w] = ok ? "Active" : "Stopped";
      n.ad[w] = ok ? "Idle" : "Absent";
      n.turn[w] = "AtNext";
      n.last[w] = ok ? "LNone" : s.last[w];
      n.tries[w] = ok ? s.tries[w] : s.tries[w] + 1;
      n.done6[w] = ok || s.tries[w] + 1 === 3;
      return done("OS6Resume", w);
    }
    case "s6_reconcile": {
      const w = wp();
      if (s.phase !== "S6") return refuse("needs S6");
      if (!(s.l6[w] === "Active" && s.ad[w] === "Absent")) return refuse("needs active absent");
      n.l6[w] = "Stopped";
      n.tries[w] = s.done6[w] ? s.tries[w] + 1 : s.tries[w];
      n.done6[w] = s.done6[w] && s.tries[w] + 1 === 3;
      return done("OS6Reconcile", w);
    }
    case "s6_done":
      if (s.phase !== "S6") return refuse("needs S6");
      if (
        !WORKERS.every((w) =>
          (s.l6[w] !== "Stopped" || s.done6[w]) && (s.l6[w] !== "Active" || s.ad[w] !== "Absent")
        )
      ) return refuse("S6 has unfinished workers");
      n.phase = s.ret ? (s.mode === "KPause" ? "S9" : "Running") : "S7";
      n.ret_done = s.ret_done || s.ret;
      return done("OS6Done");
    case "s7":
      if (s.phase !== "S7") return refuse("needs S7");
      n.phase = "S8";
      n.rpend = false;
      return done("OS7");
    case "s8_item":
      if (s.phase !== "S8") return refuse("needs S8");
      if (!s.ho) return refuse("no handoff item");
      n.ho = false;
      return done("OS8Item");
    case "s8_done":
      if (s.phase !== "S8") return refuse("needs S8");
      if (s.ho) return refuse("handoff items left");
      n.phase = "S9";
      return done("OS8Done");
    case "s9":
      if (s.phase !== "S9") return refuse("needs S9");
      n.phase = "S10";
      n.trig = true;
      n.coll = true;
      return done("OS9");
    case "s10":
      if (s.phase !== "S10") return refuse("needs S10");
      n.phase = "Running";
      return done("OS10");
    // ---- orchestrator rollover flag ----
    case "set_flag":
      if (s.phase === "RollingOver") return refuse("rolling over");
      n.flag = a.params.f;
      return done("OSetFlag");
    case "orch_threshold":
      if (s.phase !== "Running") return refuse("needs Running");
      n.phase = s.flag === "Allowed" ? "RollingOver" : "Running";
      n.rpend = s.flag === "Allowed" ? s.rpend : true;
      return done("OOrchThreshold");
    case "orch_rollover_done":
      if (s.phase !== "RollingOver") return refuse("needs RollingOver");
      n.phase = "Running";
      n.rpend = false;
      return done("OOrchRolloverDone");
  }
}

/** The model's state invariants (`AUX_*`, `P_*` invariants and the type bounds) that `s` violates. */
export function violatedInvariants(s: LifecycleState): string[] {
  const v: string[] = [];
  const ok = (name: string, holds: boolean) => {
    if (!holds) v.push(name);
  };
  const p = s.phase;
  const each = (f: (w: W) => boolean) => WORKERS.every(f);
  ok(
    "_bounds_tries",
    each((w) => Number.isInteger(s.tries[w]) && s.tries[w] >= 0 && s.tries[w] <= 3),
  );
  ok(
    "AUX_trig",
    (!s.ret || s.trig || s.mode === "KPause") &&
      (!(p === "Running" || p === "RollingOver" || p === "Away" || p === "S10" || p === "E1" ||
        inE27(p)) || s.trig),
  );
  ok(
    "AUX_rec_none",
    !(p === "Running" || p === "RollingOver" || (inS26(p) && p !== "S2") || inS710(p)) ||
      !anyRec(s),
  );
  ok(
    "AUX_rec_shutdown",
    (!(p === "E2" || p === "E3" || p === "E4") ||
      ((s.rde && s.mode === "KDayEnd") ||
        (s.raw && (s.mode === "KAway" || s.mode === "KPause")))) &&
      (p !== "E1" || s.mode !== "KNone"),
  );
  ok(
    "AUX_tries",
    each((w) =>
      (s.tries[w] !== 3 || (s.done6[w] && s.l6[w] === "Stopped")) &&
      (s.l6[w] !== "Stopped" || s.ad[w] === "Absent")
    ),
  );
  ok(
    "P_s6_fresh",
    !(p === "S3" || p === "S4" || p === "S5") || each((w) => !s.done6[w] && s.tries[w] === 0),
  );
  ok(
    "AUX_ret",
    !s.ret || inS26(p) || p === "Running" || p === "RollingOver" || p === "S9" || p === "S10",
  );
  ok("AUX_s7_ho", !(p === "S9" || p === "S10") || !s.ho);
  ok("AUX_pause_no_ho", !(p === "E7" && s.mode === "KPause") || !s.ho);
  ok("AUX_woke", each((w) => !s.woke[w] || (s.ad[w] === "Working" && s.turn[w] === "AtNext")));
  ok(
    "AUX_woke_unchanged",
    each((w) => !(s.woke[w] && !s.chg[w]) || anyRec(s) || actionable(s, w)),
  );
  ok(
    "AUX_idle_under_record",
    each((w) =>
      !(anyRec(s) && s.l6[w] === "Active" && s.ad[w] === "Idle" && !stopk(s, w)) ||
      (p === "E1" || (p === "E2" && !s.nt[w]) || p === "Off" || p === "S1" || p === "S2")
    ),
  );
  ok("P_one_record", !(s.rde && s.raw));
  ok("P_running_no_record", !(p === "Running" || p === "RollingOver") || !anyRec(s));
  ok("P_trig_running", !(p === "Running" || p === "Away") || (s.trig && s.coll));
  ok("P_collector_with_trigger", s.coll === s.trig);
  ok(
    "P_away_skips_e5",
    !inE58(p) || (s.mode === "KDayEnd" && s.rde) || (p === "E7" && s.mode === "KPause" && s.raw),
  );
  ok("P_away_state", p !== "Away" || (s.raw && !s.rde && s.mode === "KAway"));
  ok(
    "P_paused_state",
    p !== "Paused" || (s.raw && !s.rde && s.mode === "KPause" && !s.trig && !s.coll),
  );
  ok("P_s6_no_record", p !== "S6" || !anyRec(s));
  ok(
    "P_s6_reported_after_three",
    each((w) => !(p === "S6" && s.l6[w] === "Stopped" && s.done6[w]) || s.tries[w] === 3),
  );
  ok(
    "P_handoff_region",
    (!s.ho ||
      (p === "E7" || p === "E8" || p === "Off" || p === "S1" || inS26(p) || p === "S7" ||
        p === "S8")) && (!s.ret || !s.ho),
  );
  ok("P_no_midday_rollover", s.flag !== "Prohibited" || p !== "RollingOver");
  ok("P_stopped_absent", each((w) => s.l6[w] !== "Stopped" || s.ad[w] === "Absent"));
  ok(
    "P_stop_instance",
    each((w) =>
      !s.sr[w] || ((s.rde && s.last[w] === "LStopDE") || (s.raw && s.last[w] === "LStopAway"))
    ),
  );
  return v;
}

/** The model's step table (`stepok`): the executed operation moves along its Appendix A edge. */
function stepok(o: LOp, p: Phase, q: Phase, md: Kind, rt: boolean, fl: Flag): boolean {
  const imp = (c: boolean, r: boolean) => !c || r;
  const toEnd = md === "KAway" ? "Away" : md === "KPause" ? "E7" : "E5";
  const inPhase = o === "OEnvAnswers" || o === "OEnv" || o === "OCrash" || o === "OTickNotify" ||
    o === "ONextCan" || o === "ONextWait" || o === "ONextStop" || o === "ONextRoll" ||
    o === "ODone" || o === "OE2Notify" || o === "OE3Mark" || o === "OE3Stop" ||
    o === "OS6Resume" || o === "OS6Reconcile" || o === "OSetFlag";
  return imp(o === "OBeginDayEnd", (p === "Running" || p === "Away") && q === "E1") &&
    imp(o === "OBeginAway", p === "Running" && q === "E1") &&
    imp(o === "OBeginPause", p === "Running" && q === "E1") &&
    imp(o === "OE1", p === "E1" && q === "E2") && imp(o === "OE2Done", p === "E2" && q === "E3") &&
    imp(o === "OE3Complete", p === "E3" && q === toEnd) &&
    imp(o === "OE3Timeout", p === "E3" && q === "E4") &&
    imp(o === "OE4", p === "E4" && q === toEnd) &&
    imp(o === "OE5", p === "E5" && q === "E6") && imp(o === "OE6", p === "E6" && q === "E7") &&
    imp(o === "OE7", p === "E7" && q === (md === "KPause" ? "Paused" : "E8")) &&
    imp(o === "OE8", p === "E8" && q === "Off") &&
    imp(o === "OOrchDies", inE27(p) && q === "Off") &&
    imp(o === "OStart", (p === "Off" || p === "Paused") && q === "S1") &&
    imp(o === "OBeginReturn", p === "Away" && q === "S2") &&
    imp(o === "OBeginResume", p === "Paused" && q === "S2") &&
    imp(o === "OS1", p === "S1" && q === "S2") && imp(o === "OS2", p === "S2" && q === "S3") &&
    imp(o === "OS3", p === "S3" && q === "S4") && imp(o === "OS4", p === "S4" && q === "S5") &&
    imp(o === "OS5", p === "S5" && q === "S6") &&
    imp(o === "OS6Done", p === "S6" && q === (rt ? (md === "KPause" ? "S9" : "Running") : "S7")) &&
    imp(o === "OS7", p === "S7" && q === "S8") && imp(o === "OS8Item", p === "S8" && q === "S8") &&
    imp(o === "OS8Done", p === "S8" && q === "S9") && imp(o === "OS9", p === "S9" && q === "S10") &&
    imp(o === "OS10", p === "S10" && q === "Running") &&
    imp(
      o === "OOrchThreshold",
      p === "Running" && q === (fl === "Allowed" ? "RollingOver" : "Running"),
    ) &&
    imp(o === "OOrchRolloverDone", p === "RollingOver" && q === "Running") &&
    imp(inPhase, p === q);
}

/** The model's transition properties (`trans P_*`) that the step `o -> n` violates. */
export function violatedTransitions(o: LifecycleState, n: LifecycleState): string[] {
  const v: string[] = [];
  const ok = (name: string, holds: boolean) => {
    if (!holds) v.push(name);
  };
  const imp = (c: boolean, r: boolean) => !c || r;
  const each = (f: (w: W) => boolean) => WORKERS.every(f);
  const some = (f: (w: W) => boolean) => WORKERS.some(f);
  const op = n.lop;
  // For the contracts stated as `forall w { (lop == X and low == w) => ... }`.
  const forOp = (ops: LOp[], f: (w: W) => boolean) =>
    each((w) => imp(ops.includes(op) && n.low === w, f(w)));
  const oAny = anyRec(o);

  ok("P_record_set_e1", imp((n.rde && !o.rde) || (n.raw && !o.raw), o.phase === "E1"));
  ok(
    "P_record_clear_s2",
    imp((o.rde && !n.rde) || (o.raw && !n.raw), o.phase === "S2" || o.phase === "E1"),
  );
  ok("P_phase_edges", edge(o.phase, n.phase));
  ok("P_trig_on_s9", imp((n.trig && !o.trig) || (n.coll && !o.coll), o.phase === "S9"));
  ok("P_trig_off_e7", imp((o.trig && !n.trig) || (o.coll && !n.coll), o.phase === "E7"));
  ok(
    "P_e3_exit",
    imp(
      o.phase === "E3" && (n.phase === "E5" || n.phase === "Away" || n.phase === "E7"),
      each((w) => o.l6[w] === "Stopped"),
    ),
  );
  ok(
    "P_e3_timeout_only_unstopped",
    imp(o.phase === "E3" && n.phase === "E4", some((w) => o.l6[w] === "Active")),
  );
  ok(
    "P_shutdown_end",
    imp(
      (o.phase === "E3" || o.phase === "E4") &&
        (n.phase === "Away" || n.phase === "E5" || n.phase === "E7"),
      (n.phase === "Away") === (n.mode === "KAway") &&
        (n.phase === "E7") === (n.mode === "KPause"),
    ),
  );
  ok(
    "P_s6_exit",
    imp(
      o.phase === "S6" && n.phase !== "S6",
      n.phase === (o.ret ? (o.mode === "KPause" ? "S9" : "Running") : "S7"),
    ),
  );
  ok(
    "P_s6_complete",
    imp(
      o.phase === "S6" && n.phase !== "S6",
      each((w) => o.l6[w] !== "Stopped" || (o.done6[w] && o.tries[w] === 3)),
    ),
  );
  ok(
    "P_s6_reconciled",
    imp(
      o.phase === "S6" && n.phase !== "S6",
      each((w) => o.l6[w] !== "Active" || o.ad[w] !== "Absent"),
    ),
  );
  ok("P_handoff_written_e6", imp(n.ho && !o.ho, o.phase === "E6"));
  ok("P_handoff_consumed_s8", imp(o.ho && !n.ho, o.phase === "S8"));
  ok("P_handoff_before_s9", imp(o.phase === "S8" && n.phase === "S9", !o.ho));
  ok(
    "P_s7_consumes_rpend",
    imp(
      (o.phase === "S7" && n.phase === "S8") ||
        (o.phase === "RollingOver" && n.phase === "Running"),
      !n.rpend,
    ),
  );
  ok("P_rpend_consumed", imp(o.rpend && !n.rpend, o.phase === "S7" || o.phase === "RollingOver"));
  ok("P_rpend_set", imp(n.rpend && !o.rpend, o.phase === "Running" && o.flag === "Prohibited"));
  ok(
    "P_mark_stopped",
    each((w) =>
      imp(
        o.l6[w] === "Active" && n.l6[w] === "Stopped",
        o.ad[w] === "Absent" && (o.phase === "E3" || o.phase === "S6"),
      )
    ),
  );

  // Operation contracts on the executed operation.
  ok(
    "P_op_tick_notify",
    forOp(["OTickNotify"], (w) =>
      o.trig && o.l6[w] === "Active" && o.ad[w] === "Idle" && !oAny &&
      (o.can[w] || o.ctx[w] === "Near" || !o.held[w]) && n.ad[w] === "Working" &&
      n.turn[w] === "AtNext"),
  );
  ok(
    "P_op_e2_notify",
    forOp(
      ["OE2Notify"],
      (w) =>
        o.phase === "E2" && oAny && o.l6[w] === "Active" && o.ad[w] === "Idle" && !o.nt[w] &&
        !o.sr[w] && n.ad[w] === "Working" && n.turn[w] === "AtNext" && n.nt[w],
    ),
  );
  ok(
    "P_op_adapter_stop",
    forOp(["OE3Stop"], (w) =>
      o.phase === "E3" && o.l6[w] === "Active" && o.ad[w] === "Idle" &&
      ((o.rde && o.last[w] === "LStopDE") || (o.raw && o.last[w] === "LStopAway")) &&
      n.ad[w] === "Absent"),
  );
  ok(
    "P_op_resume",
    forOp(["OS6Resume"], (w) =>
      o.phase === "S6" && o.l6[w] === "Stopped" && !o.done6[w] && !oAny &&
      imp(o.rok[w], n.l6[w] === "Active" && n.ad[w] === "Idle") &&
      imp(!o.rok[w], n.l6[w] === "Stopped" && n.tries[w] === o.tries[w] + 1)),
  );
  ok(
    "P_op_mark",
    forOp(
      ["OE3Mark", "OS6Reconcile"],
      (w) => o.l6[w] === "Active" && o.ad[w] === "Absent" && n.l6[w] === "Stopped",
    ),
  );
  ok(
    "P_op_issue",
    forOp(
      ["ONextCan", "ONextWait", "ONextStop", "ONextRoll"],
      (w) => o.l6[w] === "Active" && o.ad[w] === "Working" && o.turn[w] === "AtNext",
    ),
  );
  ok(
    "P_op_issue_kind",
    each((w) =>
      imp(
        n.low === w,
        imp(op === "ONextCan", !oAny && o.can[w]) &&
          imp(op === "ONextWait", !oAny && !o.can[w] && o.held[w] && o.ctx[w] !== "Near") &&
          imp(op === "ONextStop", oAny) &&
          imp(op === "ONextRoll", !oAny && !o.can[w] && (o.ctx[w] === "Near" || !o.held[w])),
      )
    ),
  );
  ok(
    "P_op_done",
    forOp(
      ["ODone"],
      (w) => o.ad[w] === "Working" && o.turn[w] === "Acting" && n.turn[w] === "AtNext",
    ),
  );
  ok("P_op_e1", imp(op === "OE1", each((w) => !n.nt[w] && !n.sr[w])));
  ok("P_op_roll_fresh", forOp(["ONextRoll"], (w) => n.ctx[w] === "Unknown"));
  ok("P_op_recorded", op !== "ONone");
  ok("P_op_e6", imp(op === "OE6", n.ho === (o.ho || o.items)));
  ok(
    "P_answers_by_env",
    imp(some((w) => n.rok[w] !== o.rok[w]) || n.items !== o.items, op === "OEnvAnswers"),
  );
  ok(
    "P_op_env_crash",
    imp(op === "OEnv", each((w) => n.ad[w] === o.ad[w])) &&
      imp(
        op === "OCrash",
        each((w) => n.can[w] === o.can[w] && n.held[w] === o.held[w] && n.ctx[w] === o.ctx[w]),
      ),
  );
  ok(
    "P_op_env_answers",
    imp(
      op === "OEnvAnswers",
      each((w) => n.can[w] === o.can[w] && n.held[w] === o.held[w] && n.ctx[w] === o.ctx[w]),
    ),
  );
  ok(
    "P_op_begin",
    imp(op === "OBeginDayEnd", n.mode === "KDayEnd") &&
      imp(op === "OBeginAway", n.mode === "KAway") &&
      imp(op === "OBeginPause", n.mode === "KPause") &&
      imp(op === "OSetFlag", n.rpend === o.rpend && n.phase === o.phase),
  );
  ok("P_step_table", stepok(op, o.phase, n.phase, o.mode, o.ret, o.flag));
  ok(
    "P_resume_idle",
    each((w) =>
      imp(
        o.ad[w] === "Absent" && n.ad[w] !== "Absent",
        n.ad[w] === "Idle" && n.turn[w] === "AtNext",
      )
    ),
  );
  ok(
    "P_absent_keeps_last",
    each((w) => imp(o.ad[w] !== "Absent" && n.ad[w] === "Absent", n.last[w] === o.last[w])),
  );
  ok(
    "P_resume_stopped",
    each((w) =>
      imp(
        o.ad[w] === "Absent" && n.ad[w] !== "Absent",
        o.l6[w] === "Stopped" && n.l6[w] === "Active" && o.phase === "S6" && !oAny,
      )
    ),
  );
  ok(
    "P_notify",
    each((w) =>
      imp(
        o.ad[w] === "Idle" && n.ad[w] === "Working",
        o.l6[w] === "Active" &&
          ((o.phase === "E2" && oAny && !o.nt[w]) ||
            (o.trig && !oAny && (o.can[w] || o.ctx[w] === "Near" || !o.held[w]))),
      )
    ),
  );
  ok(
    "P_can_issued",
    each((w) =>
      imp(
        o.turn[w] === "AtNext" && n.turn[w] === "Acting",
        o.l6[w] === "Active" && o.ad[w] === "Working" && !oAny && o.can[w],
      )
    ),
  );
  ok(
    "P_issue_ready",
    each((w) =>
      imp(
        n.last[w] !== o.last[w] && n.last[w] !== "LNone",
        o.l6[w] === "Active" && o.ad[w] === "Working" && o.turn[w] === "AtNext",
      )
    ),
  );
  ok(
    "P_issued_ends_turn",
    each((w) =>
      imp(
        n.last[w] !== o.last[w] && n.last[w] !== "LNone",
        (n.last[w] === "LCan" && n.ad[w] === "Working" && n.turn[w] === "Acting") ||
          (n.last[w] !== "LCan" && n.ad[w] === "Idle"),
      )
    ),
  );
  ok(
    "P_turn_end",
    each((w) =>
      imp(
        o.ad[w] === "Working" && n.ad[w] === "Idle",
        o.l6[w] === "Active" && o.turn[w] === "AtNext" && n.last[w] !== "LCan" &&
          n.last[w] !== "LNone",
      )
    ),
  );
  ok(
    "P_last_recorded",
    each((w) => imp(o.turn[w] === "AtNext" && n.turn[w] === "Acting", n.last[w] === "LCan")),
  );
  ok(
    "P_stop_kind",
    each((w) => imp(o.ad[w] === "Working" && n.ad[w] === "Idle" && n.last[w] === "LStopDE", o.rde)),
  );
  ok(
    "P_stop_kind_away",
    each((w) =>
      imp(o.ad[w] === "Working" && n.ad[w] === "Idle" && n.last[w] === "LStopAway", o.raw && !o.rde)
    ),
  );
  ok(
    "P_wait_reason",
    each((w) =>
      imp(
        o.ad[w] === "Working" && n.ad[w] === "Idle" && n.last[w] === "LWait",
        !oAny && !o.can[w] && o.held[w] && o.ctx[w] !== "Near",
      )
    ),
  );
  ok(
    "P_roll_reason",
    each((w) =>
      imp(
        o.ad[w] === "Working" && n.ad[w] === "Idle" && n.last[w] === "LRoll",
        !oAny && !o.can[w] && (o.ctx[w] === "Near" || !o.held[w]),
      )
    ),
  );
  ok(
    "P_r14_no_empty_wake",
    each((w) =>
      !(o.woke[w] && !o.chg[w] && o.ad[w] === "Working" && n.ad[w] === "Idle" &&
        n.last[w] === "LWait")
    ),
  );
  ok(
    "P_r14_no_repeat_stop",
    each((w) => imp(o.ad[w] === "Idle" && n.ad[w] === "Working", !o.sr[w])),
  );
  ok(
    "P_s6_absent_again_counts",
    each((w) =>
      imp(
        o.phase === "S6" && o.l6[w] === "Active" && n.l6[w] === "Stopped" && o.done6[w],
        n.tries[w] === o.tries[w] + 1 && n.done6[w] === (n.tries[w] === 3),
      )
    ),
  );
  return v;
}

/** Every instantiation of every operation (87 for N = 2): the parameter space of the model. */
export function allLifecycleActions(): LifecycleAction[] {
  const out: LifecycleAction[] = [];
  const noParams = [
    "orch_dies",
    "begin_day_end",
    "begin_away",
    "begin_pause",
    "e1",
    "e2_done",
    "e3_complete",
    "e3_timeout",
    "e4",
    "e5",
    "e6",
    "e7",
    "e8",
    "start",
    "begin_return",
    "begin_resume",
    "s1",
    "s2",
    "s3",
    "s4",
    "s5",
    "s6_done",
    "s7",
    "s8_item",
    "s8_done",
    "s9",
    "s10",
    "orch_threshold",
    "orch_rollover_done",
  ] as const;
  const perW = [
    "crash",
    "tick_notify",
    "next_can",
    "next_wait",
    "next_stop",
    "next_roll",
    "done",
    "e2_notify",
    "e3_mark",
    "e3_stop",
    "s6_resume",
    "s6_reconcile",
  ] as const;
  for (const w of WORKERS) {
    for (const c of [false, true]) {
      for (const h of [false, true]) {
        for (const x of CTXS) out.push({ name: "env", params: { w, c, h, x } });
      }
    }
    for (const r of [false, true]) {
      for (const it of [false, true]) out.push({ name: "env_answers", params: { w, r, it } });
    }
    for (const name of perW) out.push({ name, params: { w } });
  }
  for (const name of noParams) out.push({ name, params: {} });
  for (const f of FLAGS) out.push({ name: "set_flag", params: { f } });
  return out;
}
