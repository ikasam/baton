// The day start and return steps (spec Appendix A S1-S10, return = S2-S6; model
// spec/lifecycle.fsl `start`, `begin_return`, `s1` .. `s10`, `orch_rollover_done`). PR B of child 7.
//
// Entry points (no new RECEIVE token):
//   - `beginStart`: the model's environment action `start` (phase Off -> S1, or Paused -> S1 when the
//     pause began on another day). The writing `next` of
//     an orchestrator session calls it while the machine is Off, for a session that has NOT acted
//     since the last shutdown began (a NEW session; a session name reused across the day end never
//     starts a day by itself: it gets the stop).
//   - `beginReturn`: RECEIVE `return` while the phase is Away (Away -> S2, `ret`).
// Every step is the same shape as the day end steps (src/day/steps.ts): run under the ONE gate lock
// (`runStartStep` is called by `runStep` with it held), re-check the premise against real facts and
// ask the verified port whether the transition is legal, record the INTENT first (L1 exec
// `day <step> <record> [<worker>] intent`), then the effect, then the advance of day.json, then a
// `done` exec. A retry completes only what is missing; a retry whose parameters differ from the
// committed intent is refused naming the committed one. A step that fails after its retries gives a
// REPORT and the machine STAYS at it (the next `tick` retries it, also while the trigger is off).

import type { Phase } from "../core/lifecycle.ts";
import type { UsageReading } from "../dispatch/types.ts";
import { throttle } from "../dispatch/usage.ts";
import { releaseMachineRecord } from "../request/lifecycle_write.ts";
import { adoptEarlierOrchestrators, planHandover } from "./adoption.ts";
import { basicFacts } from "./basic.ts";
import { transferItem, verifyItem } from "./consume.ts";
import {
  checkHandoff,
  type HandoffFile,
  type HandoffItem,
  hasUnconsumed,
  isHandoffKind,
  readHandoff,
  writeHandoff,
} from "./handoff.ts";
import { legalAll, legalPhase, legalWorker } from "./projection.ts";
import type { WorkerFact } from "./projection.ts";
import {
  type DayState,
  readDay,
  SAFE_ITEM,
  type StartStepName,
  type ViewHint,
  writeDay,
} from "./state.ts";
import { enableSwitch } from "./trigger.ts";
import {
  advance,
  type BeginOutcome,
  type DayDeps,
  execOf,
  fail,
  failStep,
  intent,
  isLockError,
  key,
  loadFacts,
  machineWorkers,
  msg,
  phaseOfStep,
  report,
  type StepCaller,
  type StepOpts,
  type StepOutcome,
  underLock,
  USAGE_SAMPLES_FILE,
  writeExec,
} from "./steps.ts";

const srank = (p: Phase): number | undefined => {
  const m = /^S(\d+)$/.exec(p);
  return m ? Number(m[1]) : p === "Running" ? 11 : undefined;
};

const byId = <T extends { id: string }>(a: T, b: T) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/** The L6 record of the orchestrator session, made idempotently (never overwrites a handle). */
export async function ensureOrchestrator(
  deps: Pick<DayDeps, "registry" | "claudeSessionId" | "cwd">,
  session: string,
): Promise<"created" | "kept" | "updated"> {
  const cur = await deps.registry.get(session);
  if (!cur) {
    // baton did not create this session: no adapter handle (a notify to it is skipped), the
    // Claude session id when the process env gave one (the transcript lookup reads it).
    await deps.registry.upsert({
      id: session,
      runtime: "self",
      handle: "",
      cwd: deps.cwd ?? "",
      env: deps.claudeSessionId ? { CLAUDE_SESSION_ID: deps.claudeSessionId } : {},
      model: "",
      agent_definition: "orchestrator",
      role: "orchestrator",
      state: "working",
    });
    return "created";
  }
  if (cur.role !== "orchestrator") {
    throw new Error(`session ${session} is registered as ${cur.role}, not as an orchestrator`);
  }
  const env = { ...cur.env };
  let changed = false;
  // A self-registered orchestrator's Claude session id follows the process (a `/clear` or a restart
  // gives the same orchestrator name a new id, and the audit must read the transcript of the
  // current one). A record baton made through an adapter keeps the id it was started with.
  if (
    deps.claudeSessionId &&
    (env["CLAUDE_SESSION_ID"] === undefined ||
      (cur.runtime === "self" && env["CLAUDE_SESSION_ID"] !== deps.claudeSessionId))
  ) {
    env["CLAUDE_SESSION_ID"] = deps.claudeSessionId;
    changed = true;
  }
  let state = cur.state;
  if (state === "planned" || state === "starting" || state === "resuming") {
    state = "working";
    changed = true;
  }
  if (changed) await deps.registry.upsert({ ...cur, env, state });
  return changed ? "updated" : "kept";
}

// ---- begin -------------------------------------------------------------------------------------

export type StartBegin =
  | { kind: "started"; record: string }
  | { kind: "already" }
  /** Not a day start (the phase is not Off, or the session is not new): the ordinary decisions. */
  | { kind: "no"; why: string }
  /** A lock timeout, an unreadable day state or a write error: nothing was started, retry. */
  | { kind: "transient"; why: string };

type BeginDeps =
  & Pick<DayDeps, "stateDir" | "log" | "lock" | "newUuid" | "claudeSessionId" | "cwd">
  & { registry?: DayDeps["registry"] };

const ensure = async (deps: BeginDeps, session: string) => {
  if (deps.registry) await ensureOrchestrator({ ...deps, registry: deps.registry }, session);
};

/**
 * The model's `start` (Off -> S1) for the session that pulls the first `next`. Under the gate lock
 * the phase is read again (two concurrent `next` at Off yield ONE S1); the begin intent is written
 * before day.json, and a retry of the same begin reuses its record.
 */
export async function beginStart(deps: BeginDeps, who: StepCaller): Promise<StartBegin> {
  const r = await underLock(deps.lock, async (): Promise<StartBegin> => {
    let day: DayState;
    try {
      day = await readDay(deps.stateDir);
    } catch (e) {
      return { kind: "transient", why: `the day state is unreadable (${msg(e)})` };
    }
    if (day.phase === "S1" && day.orch === who.session) return { kind: "already" };
    // A pause that began on another day is resumed as a day start (the model's `start` is legal from
    // Paused): the same entry as after a day end, the first `next` of a NEW orchestrator session.
    const fromPause = day.phase === "Paused" && !sameLocalDay(day.begun_at, deps.log.now());
    if (day.phase !== "Off" && !fromPause) {
      return {
        kind: "no",
        why: day.phase === "Paused"
          ? "the machine is paused (today): `resume` ends it"
          : `the machine is at ${day.phase}`,
      };
    }
    // A NEW session issued NO day-step action (a RUN `day:*`) and no STOP of the shutdown record
    // since the shutdown began. A RECEIVE, a RULE_REVIEW, a WAIT ... issued in the interim do not
    // count; a session that ran the E-steps (the day-end session) is the old one.
    const acted = [...(await deps.log.actions()).values()].some((a) =>
      a.session === who.session && (!day.begun_at || a.issued_at >= day.begun_at) &&
      ((a.kind === "RUN" && (a.task ?? "").startsWith("day:")) ||
        (a.kind === "STOP" && (a.detail === "day_end" || a.detail === "away")))
    );
    if (acted) {
      return {
        kind: "no",
        why: "this session already ran a day step or was stopped since the last shutdown began: " +
          "a day start is the first `next` of a NEW orchestrator session",
      };
    }
    const legal = legalPhase(await basicFacts(deps.stateDir, day), "start");
    if (!legal.ok) return { kind: "no", why: legal.reason };
    // The intent comes BEFORE day.json: a crash between the two leaves it, and the retry of the
    // same begin (same session, same shutdown) completes with the same record.
    const after = `after ${day.record ?? "-"}`;
    let record = (deps.newUuid ?? (() => crypto.randomUUID()))();
    for (const e of await deps.log.events()) {
      if (e.type !== "exec" || e.session !== who.session || e.detail !== after) continue;
      const m = /^day begin start (\S+)$/.exec(e.command);
      if (m) record = m[1];
    }
    const cmd = `day begin start ${record}`;
    if (!(await execOf(deps, cmd))) {
      await writeExec(deps, { actionId: null, session: who.session }, cmd, true, after);
    }
    await ensure(deps, who.session);
    await writeDay(deps.stateDir, {
      ...day,
      phase: legal.state.phase,
      ret: false,
      record,
      prev_record: day.record,
      orch: who.session,
      begun_at: deps.log.now(),
      e3_deadline: null,
      workers: {},
      failed: null,
    });
    return { kind: "started", record };
  }).catch((e): StartBegin => ({
    kind: "transient",
    why: `the begin could not be written (${msg(e)})`,
  }));
  if (isLockError(r)) {
    return { kind: "transient", why: `the gate lock could not be taken (${r.lockError})` };
  }
  return r;
}

/**
 * The model's `begin_return` (Away -> S2, `ret`), called by RECEIVE `return`. The same RECEIVE again
 * is idempotent; the begin intent (`day begin return <record>`, under the RECEIVE's action id) is
 * written before day.json.
 */
export async function beginReturn(
  deps: BeginDeps,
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
    let record = (deps.newUuid ?? (() => crypto.randomUUID()))();
    let began = false;
    if (who.actionId) {
      for (const e of await deps.log.events()) {
        if (e.type !== "exec" || e.id !== who.actionId || !e.ok) continue;
        const m = /^day begin return (\S+)$/.exec(e.command);
        if (m) {
          record = m[1];
          began = true;
          break;
        }
      }
    }
    if (began && day.record === record && day.ret) {
      return { ok: true, record, already: true, message: "return is already in progress" };
    }
    if (day.phase !== "Away") {
      return {
        ok: false,
        refused: `the machine is at ${day.phase}: return starts only from away`,
      };
    }
    const legal = legalPhase(await basicFacts(deps.stateDir, day), "begin_return");
    if (!legal.ok) return { ok: false, refused: legal.reason };
    const cmd = `day begin return ${record}`;
    if (!(await execOf(deps, cmd))) await writeExec(deps, who, cmd, true, "from Away");
    await ensure(deps, who.session);
    await writeDay(deps.stateDir, {
      ...day,
      phase: legal.state.phase,
      ret: true,
      record,
      prev_record: day.record,
      orch: who.session,
      begun_at: deps.log.now(),
      e3_deadline: null,
      workers: {},
      failed: null,
    });
    return { ok: true, record, already: false, message: "return begun: the machine is at S2" };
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

/**
 * The day boundary baton uses to read a resume as a day start: the LOCAL calendar date of the
 * machine's time zone (`TZ`), compared between the time the pause began and now. baton had no other
 * definition of "the day" (the day end and start are commands, not clock times). An unknown time
 * (no `begun_at`) is another day: the day start loses nothing a resume would have done.
 * It is the "other day" of both entries: RECEIVE `resume` refuses and the first `next` of a NEW
 * orchestrator session starts the day (`beginStart`, the model's `start` from Paused).
 */
export function sameLocalDay(since: string | null, now: string): boolean {
  if (!since) return false;
  const a = new Date(since);
  const b = new Date(now);
  if (Number.isNaN(a.getTime()) || Number.isNaN(b.getTime())) return false;
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate();
}

/**
 * RECEIVE `resume` while the phase is `Paused`, on the day the pause began: the model's
 * `begin_resume` (Paused -> S2, `ret`): S2-S6 bring the workers back, S9 enables the trigger, S10
 * reports, then running. On another day a resume is a DAY START, and a day start is begun by a NEW
 * orchestrator session (its first `next`, `beginStart`), never by the session that received the turn:
 * that session would be its own successor and the orchestrator rollover (S7) would be lost. So the
 * resume is refused here, naming that entry, and nothing is written. The same RECEIVE again is
 * idempotent; the begin intent (`day begin resume <record>`, under the RECEIVE's action id) is
 * written before day.json.
 */
export async function beginResume(
  deps: BeginDeps,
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
    let record = (deps.newUuid ?? (() => crypto.randomUUID()))();
    let began = false;
    if (who.actionId) {
      for (const e of await deps.log.events()) {
        if (e.type !== "exec" || e.id !== who.actionId || !e.ok) continue;
        const m = /^day begin resume (\S+)$/.exec(e.command);
        if (m) {
          record = m[1];
          began = true;
          break;
        }
      }
    }
    if (began && day.record === record) {
      return { ok: true, record, already: true, message: "resume is already in progress" };
    }
    if (day.phase !== "Paused") {
      return {
        ok: false,
        refused: `the machine is at ${day.phase}: resume starts only from paused` +
          (day.phase === "Away" ? " (an away ends with `return`)" : ""),
      };
    }
    const now = deps.log.now();
    if (!sameLocalDay(day.begun_at, now)) {
      return {
        ok: false,
        refused: "the pause began on another day, so resume is a day start, which a NEW " +
          "orchestrator session begins (start one: its first `baton next` begins the day, so the " +
          "orchestrator rollover and the daily steps are not missed)",
      };
    }
    const legal = legalPhase(await basicFacts(deps.stateDir, day), "begin_resume");
    if (!legal.ok) return { ok: false, refused: legal.reason };
    const cmd = `day begin resume ${record}`;
    if (!(await execOf(deps, cmd))) await writeExec(deps, who, cmd, true, "from Paused");
    await ensure(deps, who.session);
    await writeDay(deps.stateDir, {
      ...day,
      phase: legal.state.phase,
      ret: true,
      record,
      prev_record: day.record,
      orch: who.session,
      begun_at: now,
      e3_deadline: null,
      workers: {},
      failed: null,
    });
    return { ok: true, record, already: false, message: "resume begun: the machine is at S2" };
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

/** The common premise check of a start step (the lock is held by the caller). */
async function sgate(
  deps: DayDeps,
  step: StartStepName,
  opts: StepOpts,
): Promise<{ day: DayState; record: string } | StepOutcome> {
  let day: DayState;
  try {
    day = await readDay(deps.stateDir);
  } catch (e) {
    return fail(msg(e));
  }
  const rank = srank(day.phase);
  if (!day.record || rank === undefined) {
    return fail(
      `day ${step}: no day start or return is in progress (the machine is at ${day.phase})`,
    );
  }
  if (opts.record !== undefined && opts.record !== day.record) {
    return fail(
      `day ${step}: record ${opts.record} is not the current record (${day.record}); nothing was done`,
    );
  }
  const want = srank(phaseOfStep(step))!;
  if (day.ret && day.mode === "KPause" && (want === 7 || want === 8) && rank !== 11) {
    return fail(
      `day ${step}: a resume runs S2-S6, S9 and S10 only (S7 and S8 are skipped); nothing was done`,
    );
  }
  if (day.ret && day.mode !== "KPause" && want >= 7 && rank !== 11) {
    return fail(`day ${step}: a return runs S2-S6 only (S7-S10 are skipped); nothing was done`);
  }
  if (rank === want) return { day, record: day.record };
  if (rank > want) {
    return {
      ok: true,
      already: true,
      phase: day.phase,
      lines: [
        `day ${step} already committed under record ${day.record} (the machine is at ${day.phase})`,
      ],
    };
  }
  return fail(
    `day ${step}: the machine is at ${day.phase}, not ${phaseOfStep(step)}; nothing was done`,
  );
}

const isGate = (x: unknown): x is { day: DayState; record: string } =>
  typeof x === "object" && x !== null && "day" in x;

/** One start step, with the gate lock already held. */
export async function runStartStep(
  deps: DayDeps,
  step: StartStepName,
  who: StepCaller,
  opts: StepOpts,
): Promise<StepOutcome> {
  if (step === "rollover") return await rolloverStep(deps, who, opts);
  const g = await sgate(deps, step, opts);
  if (!isGate(g)) return g;
  let worker: string | undefined;
  try {
    switch (step) {
      case "s1":
        return await s1(deps, who, g.day, g.record);
      case "s2":
        return await s2(deps, who, g.day, g.record);
      case "s3":
        return await s3(deps, who, g.day, g.record);
      case "s4":
        return await s4(deps, who, g.day, g.record);
      case "s5":
        return await s5(deps, who, g.day, g.record);
      case "s6":
        worker = opts.worker;
        return await s6(deps, who, g.day, g.record, opts);
      case "s7":
        return await s7(deps, who, g.day, g.record);
      case "s8":
        return await s8(deps, who, g.day, g.record, opts);
      case "s9":
        return await s9(deps, who, g.day, g.record);
      case "s10":
        return await s10(deps, who, g.day, g.record);
      default:
        return fail(`day ${step}: not a step command`);
    }
  } catch (e) {
    return await failStep(deps, who, step, g.record, worker, msg(e));
  }
}

const done = (
  deps: DayDeps,
  who: StepCaller,
  step: string,
  record: string,
  detail?: string,
) => writeExec(deps, who, `${key(step, record)} done`, true, detail);

// S1: read the predecessor's structured handoff.
async function s1(deps: DayDeps, who: StepCaller, day: DayState, record: string) {
  const facts = await loadFacts(deps, day, { handoff: "none" });
  const legal = legalPhase(facts, "s1");
  if (!legal.ok) return fail(`S1 is not legal: ${legal.reason}`);
  const it = await intent(deps, who, "s1", record, undefined, "read");
  if (typeof it === "object") return fail(it.conflict);
  await ensureOrchestrator(deps, day.orch ?? who.session);
  const lines: string[] = [];
  let h: HandoffFile | null;
  try {
    h = await readHandoff(deps.stateDir);
  } catch (e) {
    // a handoff that exists but cannot be read is NOT `missing`: items may be inside it
    return await failStep(
      deps,
      who,
      "s1",
      record,
      undefined,
      `the predecessor's handoff.json cannot be read (${msg(e)}); it is not treated as missing, ` +
        "nothing was consumed, the day does not start",
    );
  }
  if (h === null) {
    lines.push(
      await report(
        deps,
        who,
        "day_start_handoff_missing",
        record,
        undefined,
        "there is no handoff.json: the predecessor left none (the day start goes on)",
      ),
    );
  } else {
    lines.push(
      `S1: handoff.json holds ${h.items.length} item(s), ${
        h.items.filter((i) => !i.consumed).length
      } unconsumed`,
    );
  }
  await writeDay(deps.stateDir, advance(day, legal.state.phase));
  await done(deps, who, "s1", record, h === null ? "missing" : `${h.items.length} items`);
  return { ok: true, phase: legal.state.phase, lines };
}

// S2: release the preceding lifecycle record, whether its shutdown completed or not.
async function s2(deps: DayDeps, who: StepCaller, day: DayState, record: string) {
  const facts = await loadFacts(deps, day);
  const legal = legalPhase(facts, "s2");
  if (!legal.ok) return fail(`S2 is not legal: ${legal.reason}`);
  const it = await intent(deps, who, "s2", record, undefined, "release");
  if (typeof it === "object") return fail(it.conflict);
  const released = await releaseMachineRecord(deps.stateDir);
  // the per-worker failure count and the S6 mark start fresh (the model's P_s6_fresh)
  const workers: DayState["workers"] = {};
  for (const w of facts.workers) workers[w.id] = { nt: false, tries: 0, done6: false };
  await writeDay(deps.stateDir, advance(day, legal.state.phase, { workers }));
  await done(deps, who, "s2", record, released.length ? released.join("+") : "none");
  return {
    ok: true,
    phase: legal.state.phase,
    lines: [
      released.length
        ? `S2: the ${released.join(" and ")} record is released`
        : "S2: there was no day_end / away record to release",
    ],
  };
}

/** The numeric fields of an audit summary, and the length of its lists (as `<name>_count`). */
export function auditCounts(s: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  if (typeof s === "object" && s !== null) {
    for (const [k, v] of Object.entries(s)) {
      if (typeof v === "number") out[k] = v;
      else if (Array.isArray(v)) out[`${k}_count`] = v.length;
    }
  }
  return out;
}

// S3: the audit catch-up from the last cursor (the same code path as `baton audit`).
async function s3(deps: DayDeps, who: StepCaller, day: DayState, record: string) {
  const facts = await loadFacts(deps, day);
  const legal = legalPhase(facts, "s3");
  if (!legal.ok) return fail(`S3 is not legal: ${legal.reason}`);
  const it = await intent(deps, who, "s3", record, undefined, "audit");
  if (typeof it === "object") return fail(it.conflict);
  const audited = `${key("s3", record)} audited`;
  let ev = await execOf(deps, audited);
  if (!ev) {
    if (!deps.audit) {
      return await failStep(deps, who, "s3", record, undefined, "no audit runner is available");
    }
    const summary = await deps.audit();
    // only the COUNTS go into L1 (the summary names sessions and transcripts: the audit stores
    // hashes only, and so does this record)
    await writeExec(deps, who, audited, true, JSON.stringify(auditCounts(summary)));
    ev = await execOf(deps, audited);
  }
  await writeDay(deps.stateDir, advance(day, legal.state.phase));
  await done(deps, who, "s3", record);
  return {
    ok: true,
    phase: legal.state.phase,
    lines: [`S3: the audit caught up (${ev && ev.type === "exec" ? ev.detail : ""})`],
  };
}

// S4: the wake-due and overdue listing (read-only), recorded as one L1 exec.
async function s4(deps: DayDeps, who: StepCaller, day: DayState, record: string) {
  const facts = await loadFacts(deps, day);
  const legal = legalPhase(facts, "s4");
  if (!legal.ok) return fail(`S4 is not legal: ${legal.reason}`);
  const it = await intent(deps, who, "s4", record, undefined, "list");
  if (typeof it === "object") return fail(it.conflict);
  const listed = `${key("s4", record)} listed`;
  let ev = await execOf(deps, listed);
  if (!ev) {
    if (!deps.listTimed) {
      return await failStep(
        deps,
        who,
        "s4",
        record,
        undefined,
        "the task store cannot be read (no beads dir): the wake-due and overdue tasks cannot be listed",
      );
    }
    const l = await deps.listTimed(deps.clock());
    await writeExec(
      deps,
      who,
      listed,
      true,
      JSON.stringify({ wake_due: [...l.wakeDue].sort(), overdue: [...l.overdue].sort() }),
    );
    ev = await execOf(deps, listed);
  }
  const l = JSON.parse(ev && ev.type === "exec" ? ev.detail ?? "{}" : "{}") as {
    wake_due: string[];
    overdue: string[];
  };
  await writeDay(deps.stateDir, advance(day, legal.state.phase));
  await done(deps, who, "s4", record, `${l.wake_due.length} wake-due, ${l.overdue.length} overdue`);
  return {
    ok: true,
    phase: legal.state.phase,
    lines: [
      `S4: ${l.wake_due.length} deferred task(s) due to wake${
        l.wake_due.length ? `: ${l.wake_due.join(", ")}` : ""
      }; ${l.overdue.length} task(s) past their due${
        l.overdue.length ? `: ${l.overdue.join(", ")}` : ""
      }`,
    ],
  };
}

// S5: the usage read (L5), like E5; over the limit -> `throttling set` is recorded.
async function s5(deps: DayDeps, who: StepCaller, day: DayState, record: string) {
  const facts = await loadFacts(deps, day);
  const legal = legalPhase(facts, "s5");
  if (!legal.ok) return fail(`S5 is not legal: ${legal.reason}`);
  const it = await intent(deps, who, "s5", record, undefined, "usage");
  if (typeof it === "object") return fail(it.conflict);
  const path = `${deps.stateDir}/${USAGE_SAMPLES_FILE}`;
  let text = "";
  try {
    text = await Deno.readTextFile(path);
  } catch (e) {
    if (!(e instanceof Deno.errors.NotFound)) throw e;
  }
  const u: UsageReading = deps.readUsage
    ? await deps.readUsage()
    : { known: false, reason: "no usage reader" };
  const th = u.known ? throttle(u, { labels: [], chain: [] }, deps.fiveHourLimit) : undefined;
  if (!text.split("\n").some((l) => l.includes(`"record":"${record}"`))) {
    const rec = u.known
      ? {
        record,
        at: deps.log.now(),
        phase: "day_start",
        known: true,
        week_share: u.weekShare,
        five_hour_share: u.fiveHourShare,
        observed_at: u.observedAt,
        throttled: th!.throttled,
      }
      : { record, at: deps.log.now(), phase: "day_start", known: false, reason: u.reason };
    await Deno.mkdir(deps.stateDir, { recursive: true });
    await Deno.writeTextFile(path, JSON.stringify(rec) + "\n", { append: true });
  }
  const tcmd = `${key("s5", record)} throttle`;
  let tev = await execOf(deps, tcmd);
  if (!tev) {
    // The dispatch throttle reads usage.json on every decision, so "throttling set" records that it
    // is in force; an unknown reading never throttles and stays unknown.
    const detail = !u.known
      ? `unknown: ${u.reason}`
      : th!.throttled
      ? `in force: ${th!.reason}`
      : "not in force";
    await writeExec(deps, who, tcmd, true, detail);
    tev = await execOf(deps, tcmd);
  }
  await writeDay(deps.stateDir, advance(day, legal.state.phase));
  await done(deps, who, "s5", record);
  return {
    ok: true,
    phase: legal.state.phase,
    lines: [
      `S5: the usage reading is recorded in ${USAGE_SAMPLES_FILE}; throttling ${
        tev && tev.type === "exec" ? tev.detail : ""
      }`,
    ],
  };
}

/**
 * A resumed worker (done6) that was absent again: its L6 record was marked `stopped` but the crash
 * came before day.json counted the failed attempt. A legitimate `Stopped` + done6 worker has
 * exactly three failed attempts, so `tries < 3` can only be this half-done mark: the retry completes
 * the counting (once: the count is committed by the day.json write).
 */
const halfMarked = (w: WorkerFact) => w.l6 === "Stopped" && w.done6 && w.tries < 3;

/** The workers S6 looks at: `planned` / `starting` sessions are not alive yet (never resumed). */
async function s6Facts(deps: DayDeps, day: DayState) {
  const facts = await loadFacts(deps, day);
  const recs = new Map((await machineWorkers(deps)).map((r) => [r.id, r]));
  const workers = facts.workers.map((w): WorkerFact => {
    const st = recs.get(w.id)?.state;
    return st === "planned" || st === "starting"
      ? { ...w, l6: "Active", ad: "Working", adapterKnown: true }
      : w;
  });
  return { facts: { ...facts, workers }, recs };
}

const withWorker = <F extends { workers: WorkerFact[] }>(f: F, w: WorkerFact): F => ({
  ...f,
  workers: f.workers.map((x) => x.id === w.id ? w : x),
});

// S6: resume each stopped worker, ONE per action.
async function s6(
  deps: DayDeps,
  who: StepCaller,
  day: DayState,
  record: string,
  opts: StepOpts,
): Promise<StepOutcome> {
  const { facts, recs } = await s6Facts(deps, day);
  // an Active session whose adapter state cannot be read is not "present": S6 does not finish on it
  const blind = facts.workers.filter((w) => w.l6 === "Active" && !w.adapterKnown);
  if (blind.length > 0) {
    return await failStep(
      deps,
      who,
      "s6",
      record,
      blind[0].id,
      `the adapter state of ${blind.map((w) => w.id).join(", ")} could not be read; S6 does not ` +
        "finish on a session it could not read",
    );
  }
  const need = (w: WorkerFact) =>
    (w.l6 === "Stopped" && !w.done6) || (w.l6 === "Active" && w.ad === "Absent") || halfMarked(w);
  let target: WorkerFact | undefined;
  if (opts.worker !== undefined) {
    target = facts.workers.find((w) => w.id === opts.worker);
    if (!target) return fail(`day s6: ${opts.worker} is not a worker of the machine`);
    if (!need(target)) {
      return { ok: true, phase: "S6", lines: [`S6: nothing to do for ${target.id}`] };
    }
  } else {
    target = [...facts.workers].sort(byId).find(need);
  }
  if (!target) return await s6Finish(deps, who, day, record, facts);
  return await s6Worker(deps, who, day, record, facts, target, recs.get(target.id)!);
}

async function s6Finish(
  deps: DayDeps,
  who: StepCaller,
  day: DayState,
  record: string,
  facts: Awaited<ReturnType<typeof s6Facts>>["facts"],
): Promise<StepOutcome> {
  const legal = legalAll(facts, "s6_done");
  if (!legal.ok) return fail(`S6 cannot finish: ${legal.reason}`);
  const what = !day.ret ? "day_start" : day.mode === "KPause" ? "resume" : "return";
  const it = await intent(deps, who, "s6.end", record, undefined, what);
  if (typeof it === "object") return fail(it.conflict);
  const lines: string[] = [];
  if (day.ret) {
    // the return ends here: S7-S10 are skipped (the model's P_s6_exit); a resume goes on to S9
    const what = day.mode === "KPause" ? "resume" : "return";
    const marks = (await deps.log.events()).filter((e) =>
      e.type === "exec" && e.command.startsWith("day s6.a") && e.command.includes(` ${record} `)
    );
    const n = (s: string) => marks.filter((e) => e.type === "exec" && e.command.endsWith(s)).length;
    lines.push(
      await report(
        deps,
        who,
        what,
        record,
        undefined,
        `the ${what} finished: ${n(" resumed")} resume(s) done, ${
          n(" failed")
        } failed attempt(s); ` +
          `the machine is ${legal.state.phase}`,
      ),
    );
  }
  await writeDay(
    deps.stateDir,
    advance(day, legal.state.phase, { ret_done: legal.state.ret_done || day.ret_done }),
  );
  await done(deps, who, "s6", record, what);
  lines.push(`S6 done (now ${legal.state.phase})`);
  return { ok: true, phase: legal.state.phase, lines };
}

async function s6Worker(
  deps: DayDeps,
  who: StepCaller,
  day: DayState,
  record: string,
  facts0: Awaited<ReturnType<typeof s6Facts>>["facts"],
  target: WorkerFact,
  rec: NonNullable<Awaited<ReturnType<DayDeps["registry"]["get"]>>>,
): Promise<StepOutcome> {
  const id = target.id;
  const lines: string[] = [];
  let facts = facts0;
  let cur = target;
  let dayNow = day;
  const setWorker = async (tries: number, done6: boolean) => {
    // progress clears an earlier failure marker of this step (the orchestrator is not held at
    // `day:s6:failed` while tick advances one worker per run)
    dayNow = {
      ...dayNow,
      failed: null,
      workers: { ...dayNow.workers, [id]: { nt: false, tries, done6 } },
    };
    await writeDay(deps.stateDir, dayNow);
  };
  // 1. ordinary rules for a session in another state: the adapter says absent -> mark it stopped (a
  // resumed session that is absent again counts as a failed attempt: the port does the arithmetic)
  if ((cur.l6 === "Active" && cur.ad === "Absent") || halfMarked(cur)) {
    if (halfMarked(cur)) {
      // the registry was marked, the count was not written: the port is asked on the state before
      // the mark (active and absent), so the attempt is counted exactly once
      cur = { ...cur, l6: "Active", ad: "Absent" };
      facts = withWorker(facts, cur);
    }
    const legal = legalWorker(facts, "s6_reconcile", id);
    if (!legal.ok) return fail(`S6: marking ${id} stopped is not legal: ${legal.reason}`);
    const mk = `s6.mark.${cur.tries}.${cur.done6 ? 1 : 0}`;
    const it = await intent(deps, who, mk, record, id, "mark");
    if (typeof it === "object") return fail(it.conflict);
    const now = await deps.registry.get(id);
    if (now && now.state !== "stopped") await deps.registry.upsert({ ...now, state: "stopped" });
    await writeExec(deps, who, `${key(mk, record, id)} marked`, true);
    await setWorker(legal.state.tries[0], legal.state.done6[0]);
    cur = { ...cur, l6: "Stopped", tries: legal.state.tries[0], done6: legal.state.done6[0] };
    facts = withWorker(facts, cur);
    lines.push(
      `S6: ${id} was absent in the adapter: marked stopped` +
        (target.done6
          ? ` (it was resumed and is absent again: ${cur.tries} failed attempt(s))`
          : ""),
    );
    if (cur.done6) {
      lines.push(
        await report(
          deps,
          who,
          "s6_resume_failed",
          record,
          id,
          `${id} did not stay up after ${cur.tries} attempts; S6 moves on, its L6 state stays stopped`,
        ),
      );
    }
  }
  // 2. resume a stopped worker that S6 has not finished with
  if (cur.l6 === "Stopped" && !cur.done6) {
    const n = cur.tries + 1;
    const rk = `s6.a${n}`;
    const command = (m: string) => `${key(rk, record, id)} ${m}`;
    let outcome: "resumed" | "failed" | undefined;
    for (const e of await deps.log.events()) {
      if (e.type !== "exec") continue;
      if (e.command === command("resumed")) outcome = "resumed";
      else if (e.command === command("failed")) outcome = "failed";
    }
    if (!outcome) {
      // the premise, read RIGHT BEFORE the effect: resume only a session that reads absent now
      let state = "unknown";
      try {
        if (deps.runtime) state = await deps.runtime.state(rec.handle);
      } catch { /* unread: not absent */ }
      const it = await intent(deps, who, rk, record, id, "resume");
      if (typeof it === "object") return fail(it.conflict);
      let detail: string;
      if (state === "absent" || state === "exited") {
        if (!deps.runtime?.resume) {
          return await failStep(deps, who, "s6", record, id, "no adapter to resume " + id);
        }
        try {
          await deps.runtime.resume(rec);
          outcome = "resumed";
          detail = "adapter resume ok";
        } catch (e) {
          outcome = "failed";
          detail = msg(e);
        }
      } else if (state === "idle" || state === "working" || state === "starting") {
        // L6 says stopped but the session is alive (started by hand, or an earlier attempt's effect
        // whose record was lost): it is never resumed a second time
        outcome = "resumed";
        detail = `found ${state}: already running, not resumed again`;
      } else {
        return await failStep(
          deps,
          who,
          "s6",
          record,
          id,
          `L6 says ${id} is stopped but the adapter reads ${state}; it is not resumed`,
        );
      }
      await writeExec(deps, who, command(outcome), outcome === "resumed", detail);
    }
    const legal = legalWorker(facts, "s6_resume", id, outcome === "resumed");
    if (!legal.ok) return fail(`S6: the resume of ${id} is not legal: ${legal.reason}`);
    if (outcome === "resumed") {
      const now = await deps.registry.get(id);
      if (now && now.state === "stopped") await deps.registry.upsert({ ...now, state: "working" });
      lines.push(`S6: ${id} is resumed`);
    } else {
      lines.push(`S6: the resume of ${id} failed (attempt ${n} of 3)`);
    }
    await setWorker(legal.state.tries[0], legal.state.done6[0]);
    if (outcome === "failed" && legal.state.done6[0]) {
      lines.push(
        await report(
          deps,
          who,
          "s6_resume_failed",
          record,
          id,
          `${id} could not be resumed after 3 attempts; S6 moves on, its L6 state stays stopped`,
        ),
      );
    }
  }
  return { ok: true, phase: "S6", lines };
}

// S7: a pending orchestrator rollover starts its successor now and retires the old session.
async function s7(deps: DayDeps, who: StepCaller, day: DayState, record: string) {
  const facts = await loadFacts(deps, day);
  const legal = legalPhase(facts, "s7");
  if (!legal.ok) return fail(`S7 is not legal: ${legal.reason}`);
  // (the intent is the same whether or not a rollover is pending: the pending flag is cleared by
  // the advance itself, so a retry must not read it as a different intent)
  const it = await intent(deps, who, "s7", record, undefined, "successor");
  if (typeof it === "object") return fail(it.conflict);
  const lines: string[] = [];
  if (day.rpend) {
    // baton starts no process here: the successor IS the orchestrator session that runs the day
    // start (`day.orch`); what S7 does is retire the PREDECESSOR orchestrator record(s) in L6
    const successor = day.orch;
    if (!successor) {
      return fail("S7: the current orchestrator session is unknown; nothing was done");
    }
    await ensureOrchestrator(deps, successor);
    const preds = (await deps.registry.list()).filter((r) =>
      r.role === "orchestrator" && r.id !== successor && r.state !== "retired" &&
      r.state !== "retiring"
    );
    for (const p of preds.sort(byId)) {
      const pit = await intent(deps, who, "s7.retire", record, p.id, "retire");
      if (typeof pit === "object") return fail(pit.conflict);
      await deps.registry.upsert({ ...p, state: "retired" });
      await writeExec(deps, who, `${key("s7.retire", record, p.id)} retired`, true);
      lines.push(`S7: the old orchestrator session ${p.id} is retired`);
    }
    if (preds.length === 0) {
      lines.push(`S7: no other orchestrator session is registered; ${successor} is the successor`);
    }
  } else {
    lines.push("S7: no orchestrator rollover is pending: skipped");
  }
  await writeDay(deps.stateDir, advance(day, legal.state.phase, { rpend: legal.state.rpend }));
  await done(deps, who, "s7", record, day.rpend ? "rollover" : "skipped");
  return { ok: true, phase: legal.state.phase, lines };
}

/** The printable token of an item: its id when that is safe in a command line, else `idx-<n>`. */
export function itemToken(items: HandoffItem[], item: HandoffItem): string {
  return SAFE_ITEM.test(item.id) ? item.id : `idx-${items.indexOf(item)}`;
}

/** The view hint of S8: the next unconsumed item (read-only), or the reason it cannot be read. */
export async function s8Hint(stateDir: string): Promise<ViewHint> {
  try {
    const h = await readHandoff(stateDir);
    const next = h?.items.find((i) => !i.consumed);
    return next ? { item: itemToken(h!.items, next) } : {};
  } catch (e) {
    return { handoffUnreadable: msg(e) };
  }
}

function pickItem(h: HandoffFile, want: string): HandoffItem | undefined {
  const m = /^idx-(\d+)$/.exec(want);
  return h.items.find((i) => i.id === want) ?? (m ? h.items[Number(m[1])] : undefined);
}

// S8: consume each handoff item, one action per item.
async function s8(
  deps: DayDeps,
  who: StepCaller,
  day: DayState,
  record: string,
  opts: StepOpts,
): Promise<StepOutcome> {
  let h: HandoffFile | null;
  try {
    h = await readHandoff(deps.stateDir);
  } catch (e) {
    return await failStep(
      deps,
      who,
      "s8",
      record,
      undefined,
      `handoff.json cannot be read (${msg(e)}); nothing was consumed`,
    );
  }
  const facts = await loadFacts(deps, day, { handoff: "none" }); // (read strictly above)
  // The FIRST S8 action, before any item and whatever items exist (a predecessor with no handoff item
  // still leaves work that arrives later: a gate closing, a review): the day-start session adopts
  // EVERY earlier orchestrator session, once (idempotent). A predecessor that cannot be handed over
  // truthfully fails S8 closed before anything moved.
  if (opts.item !== undefined && !(h && pickItem(h, opts.item))) {
    return fail(`day s8: the handoff has no item ${opts.item}; nothing was done`);
  }
  if (!day.orch) throw new Error("the day-start orchestrator session is unknown; nothing moved");
  const ia = await intent(deps, who, "s8.adopt", record, undefined, "earlier orchestrators");
  if (typeof ia === "object") return fail(ia.conflict);
  const taken = await adoptEarlierOrchestrators(deps, day.orch, record);
  const takenLine = taken.length
    ? [
      `S8: adopted the work of ${taken.map((t) => t.from).join(", ")}` +
      (taken.some((t) => t.superseded.length)
        ? `; closed as superseded, issued again by the ordinary order: ${
          taken.flatMap((t) => t.superseded).join(", ")
        }`
        : ""),
    ]
    : [];
  const open = h?.items.filter((i) => !i.consumed) ?? [];
  if (opts.item === undefined && open.length === 0) {
    // all consumed: S8 is done
    const legal = legalPhase({ ...facts, ho: false }, "s8_done");
    if (!legal.ok) return fail(`S8 cannot finish: ${legal.reason}`);
    const it = await intent(deps, who, "s8.end", record, undefined, "all consumed");
    if (typeof it === "object") return fail(it.conflict);
    await writeDay(deps.stateDir, advance(day, legal.state.phase));
    await done(deps, who, "s8", record, `${h?.items.length ?? 0} items`);
    return {
      ok: true,
      phase: legal.state.phase,
      lines: [...takenLine, `S8 done: all ${h?.items.length ?? 0} handoff item(s) are consumed`],
    };
  }
  let item: HandoffItem | undefined;
  if (opts.item !== undefined) {
    item = h ? pickItem(h, opts.item) : undefined;
    if (!item) return fail(`day s8: the handoff has no item ${opts.item}; nothing was done`);
    if (item.consumed) {
      return { ok: true, phase: "S8", lines: [`S8: ${item.id} is already consumed`] };
    }
  } else {
    item = open[0];
  }
  if (!isHandoffKind(item.kind)) {
    return await failStep(
      deps,
      who,
      "s8",
      record,
      item.id,
      `no consuming action exists for the item kind ${item.kind} (${item.id}); it is not consumed ` +
        "and S9 is not reachable (an item is never dropped)",
    );
  }
  const legal = legalPhase({ ...facts, ho: true }, "s8_item");
  if (!legal.ok) return fail(`S8: consuming ${item.id} is not legal: ${legal.reason}`);
  const it = await intent(deps, who, "s8", record, item.id, `kind=${item.kind}`);
  if (typeof it === "object") return fail(it.conflict);
  // the committed verdict is honoured on a retry; otherwise the subject is re-verified (a held task
  // of a gone holder is released inside the verification, before the verdict is recorded)
  const cctx = { who, record, to: day.orch };
  const vcmd = `${key("s8", record, item.id)} verdict`;
  let verdict: "open" | "resolved";
  const prior = await execOf(deps, vcmd);
  if (prior && prior.type === "exec" && (prior.detail === "open" || prior.detail === "resolved")) {
    verdict = prior.detail;
  } else {
    verdict = await verifyItem(
      deps,
      day,
      item,
      await deps.log.events(),
      await deps.log.actions(),
      cctx,
    );
    await writeExec(deps, who, vcmd, true, verdict);
  }
  // Still open: the work is really handed over, not just marked. Idempotent, so a retry whose
  // verdict was committed completes what is missing; a transfer that cannot be done throws (S8
  // REPORTs and stays, the item is not consumed).
  const moved = verdict === "open"
    ? await transferItem(deps, item, cctx)
    : { superseded: [] as string[] } as { from?: string; superseded: string[] };
  const at = deps.log.now();
  const updated: HandoffFile = {
    ...h!,
    items: h!.items.map((i) =>
      i.id === item!.id ? { ...i, consumed: true, outcome: verdict, consumed_at: at } : i
    ),
  };
  checkHandoff(updated);
  await writeHandoff(deps.stateDir, updated);
  await writeDay(deps.stateDir, {
    ...day,
    failed: null, // progress: an earlier failure of this step no longer holds the orchestrator
    handoff: {
      written: day.handoff.written,
      consumed: updated.items.filter((i) => i.consumed).length,
    },
  });
  await writeExec(deps, who, `${key("s8", record, item.id)} consumed`, true, verdict);
  return {
    ok: true,
    phase: "S8",
    lines: [
      ...takenLine,
      verdict === "open"
        ? `S8: ${item.id} is still open: taken over by the day-start orchestrator` +
          (moved.from
            ? ` (the work of ${moved.from} is adopted${
              moved.superseded.length
                ? `; closed as superseded, issued again by the ordinary order: ${
                  moved.superseded.join(", ")
                }`
                : ""
            })`
            : "") +
          ", left to the ordinary flow"
        : `S8: ${item.id} is resolved`,
      hasUnconsumed(updated) ? "S8: more items are left" : "S8: no item is left",
    ],
  };
}

// S9: enable the periodic trigger and start the L7 collector.
async function s9(deps: DayDeps, who: StepCaller, day: DayState, record: string) {
  const facts = await loadFacts(deps, day);
  const legal = legalPhase(facts, "s9");
  if (!legal.ok) return fail(`S9 is not legal: ${legal.reason}`);
  const it = await intent(deps, who, "s9", record, undefined, "switches");
  if (typeof it === "object") return fail(it.conflict);
  const lines: string[] = [];
  for (const sw of ["trigger", "collector"] as const) {
    const r = await enableSwitch(deps.stateDir, sw, record, deps.log.now(), deps.runHook);
    if (!r.ok) return await failStep(deps, who, "s9", record, sw, r.error);
    if (!r.already) await writeExec(deps, who, `${key("s9", record, sw)} enabled`, true, r.hook);
    lines.push(`S9: the ${sw} is enabled (hook: ${r.hook})`);
  }
  await writeDay(deps.stateDir, advance(day, legal.state.phase));
  await done(deps, who, "s9", record);
  return { ok: true, phase: legal.state.phase, lines };
}

// S10: REPORT the day start; the machine is running.
async function s10(deps: DayDeps, who: StepCaller, day: DayState, record: string) {
  const facts = await loadFacts(deps, day);
  const legal = legalPhase(facts, "s10");
  if (!legal.ok) return fail(`S10 is not legal: ${legal.reason}`);
  const it = await intent(deps, who, "s10", record, undefined, "report");
  if (typeof it === "object") return fail(it.conflict);
  if (day.ret) {
    // a resume after a pause: no day start report (no handoff was consumed, nothing was listed)
    const line = await report(
      deps,
      who,
      "resume_done",
      record,
      undefined,
      "the pause ended: the workers are back, the trigger and the collector are enabled",
    );
    await writeDay(deps.stateDir, advance(day, legal.state.phase));
    await done(deps, who, "s10", record);
    return {
      ok: true,
      phase: legal.state.phase,
      lines: [line, "S10 done: the machine is running"],
    };
  }
  const h = await readHandoff(deps.stateDir);
  const events = await deps.log.events();
  const exec = (suffix: string) =>
    events.find((e) => e.type === "exec" && e.command === `${key(suffix, record)}`);
  const throttleEv = events.find((e) =>
    e.type === "exec" && e.command === `${key("s5", record)} throttle`
  );
  const text = `the day started: ${h?.items.length ?? 0} handoff item(s) consumed; throttling ${
    throttleEv && throttleEv.type === "exec" ? throttleEv.detail : "unknown"
  }; ${exec("s4 listed") ? "wake-due and overdue listed" : "listing recorded"}`;
  const line = await report(deps, who, "day_start", record, undefined, text);
  await writeDay(deps.stateDir, advance(day, legal.state.phase));
  await done(deps, who, "s10", record);
  return { ok: true, phase: legal.state.phase, lines: [line, "S10 done: the machine is running"] };
}

// ---- the allowed mid-day orchestrator rollover (RollingOver -> Running) ---------------------------

async function rolloverStep(deps: DayDeps, who: StepCaller, opts: StepOpts): Promise<StepOutcome> {
  let day: DayState;
  try {
    day = await readDay(deps.stateDir);
  } catch (e) {
    return fail(msg(e));
  }
  if (opts.record !== undefined && opts.record !== day.record) {
    return fail(
      `day rollover: record ${opts.record} is not the current record (${day.record}); nothing was done`,
    );
  }
  if (day.phase === "Running" && day.record !== null) {
    return {
      ok: true,
      already: true,
      phase: day.phase,
      lines: [`day rollover already committed under record ${day.record}`],
    };
  }
  if (day.phase !== "RollingOver" || !day.record) {
    return fail(`day rollover: the machine is at ${day.phase}, not RollingOver; nothing was done`);
  }
  const record = day.record;
  try {
    const legal = legalPhase(await basicFacts(deps.stateDir, day), "orch_rollover_done");
    if (!legal.ok) return fail(`the rollover cannot finish: ${legal.reason}`);
    const it = await intent(deps, who, "rollover", record, undefined, "retire");
    if (typeof it === "object") return fail(it.conflict);
    // baton starts no process: the session that hit the threshold ends its turn, and the
    // successor is started by whoever starts orchestrator sessions. Its L6 record is retired.
    // The successor adopts this session's work at its first writing `next` (the successor's name is
    // not known here; src/day/adoption.ts, main.ts): fail closed now when it could not be handed
    // over truthfully, before the predecessor is retired.
    if (day.orch) {
      planHandover(await deps.log.events(), await deps.log.actions(), day.orch);
    }
    // a predecessor that was never registered in L6 is registered as retired: the successor finds
    // it there (the retired orchestrator records are the work it takes over)
    if (day.orch && !(await deps.registry.get(day.orch))) {
      await ensureOrchestrator({ ...deps, cwd: undefined, claudeSessionId: undefined }, day.orch);
    }
    const old = day.orch ? await deps.registry.get(day.orch) : null;
    if (old && old.state !== "retired") {
      await deps.registry.upsert({ ...old, state: "retired" });
      await writeExec(deps, who, `${key("rollover", record, old.id)} retired`, true);
    }
    const line = await report(
      deps,
      who,
      "orchestrator_rollover",
      record,
      undefined,
      `the orchestrator ${day.orch ?? "?"} rolled over mid-day (flag allowed): its L6 record is ` +
        "retired; start the successor session",
    );
    // begun_at is the time the rollover COMPLETED: a reading the predecessor's harness wrote while
    // the machine was rolling over predates the successor and must not start a second rollover
    await writeDay(
      deps.stateDir,
      advance(day, legal.state.phase, { rpend: legal.state.rpend, begun_at: deps.log.now() }),
    );
    await done(deps, who, "rollover", record);
    return {
      ok: true,
      phase: legal.state.phase,
      lines: [line, "rollover done: the machine is running"],
    };
  } catch (e) {
    return await failStep(deps, who, "rollover", record, undefined, msg(e));
  }
}
