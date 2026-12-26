// `baton session retire <id>` (spec 3.3 RETIRE): the line the orchestrator's RETIRE action prints.
// Under the dispatch lock and the gate lock (in that order): L6 -> retiring and a "retro_started"
// record; the locks are RELEASED while the retrospective hook runs; then, under the locks again:
// the hook's record, the adapter's stop, L6 -> retired. Before the stop a reason-1 worker that now
// holds an open task is put back to `working` instead (its task would be orphaned). A rerun
// continues from the recorded state and fills only what is missing; a hook that was started is
// never started again.
//
// The same line closes the record of an orchestrator that has ENDED (no hook, no stop: nothing is
// left to run): the current orchestrator adopts its work (the ONE adoption, src/day/adoption.ts),
// L6 -> retired and its open stall is closed `cleared`. "Ended" and "current" are read from L1:
// the current one is the live orchestrator that was issued an action most recently, after the last
// one of the ended session.
//
// The retrospective hook point: `<state dir>/policy.json` key `retrospective_hook`, the absolute
// path of an executable, run as `<path> <session id>` (no shell, 120 s timeout, its output is not
// captured: only the exit status is recorded). baton does NOT run /retrospective itself; the hook
// is whatever starts it.
// Absent = recorded as "not configured" (not a failure). A failing hook is recorded and does NOT
// block the retire: the point of a retire is to stop the session.

import type { ActionLog, LogEvent } from "../log/actions.ts";
import type { SessionRecord, SessionRegistry } from "../log/sessions.ts";
import type { RuntimeAdapter } from "../runtime/port.ts";
import type { GateLock } from "../request/gate_flow.ts";
import { POLICY_FILE } from "../day/rollover.ts";
import {
  type CommandResult,
  recordedRolloverReason,
  rolloverCancelCommand,
} from "./worker_rollover.ts";
import { isParked, type TaskView } from "../core/decide.ts";
import { adoptSession, planHandover } from "../day/adoption.ts";
import { readDay } from "../day/state.ts";
import { adopterSince, isAdoptedAway } from "../log/adopt.ts";
import { isGoneState } from "../log/sessions.ts";
import { openStall } from "../tick/stall.ts";

export const RETRO_HOOK_KEY = "retrospective_hook";
export const RETRO_HOOK_TIMEOUT_MS = 120_000;
export const RETRO_OUTPUT_MAX = 500;

export type RetroHook = (
  path: string,
  session: string,
  timeoutMs?: number,
) => Promise<{ ok: boolean; detail: string }>;

/**
 * The default hook runner: `<path> <session>`, no shell. Its stdout and stderr go nowhere (a
 * grandchild that keeps a pipe open could otherwise hang the wait), and the wait is a race against
 * a timer: on timeout the child is killed and NOT awaited. Only the exit status is recorded.
 */
export const runRetroHook: RetroHook = (path, session, timeoutMs) =>
  superviseHook(
    () =>
      new Deno.Command(path, {
        args: [session],
        stdin: "null",
        stdout: "null",
        stderr: "null",
      }).spawn(),
    timeoutMs,
  );

/** The wait of `runRetroHook` over any spawned child (a seam for tests). */
export async function superviseHook(
  spawn: () => { status: Promise<{ code: number }>; kill(signal: Deno.Signal): void },
  timeoutMs = RETRO_HOOK_TIMEOUT_MS,
): Promise<{ ok: boolean; detail: string }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const child = spawn();
    const timeout = new Promise<"timeout">((r) => {
      timer = setTimeout(() => r("timeout"), timeoutMs);
    });
    const res = await Promise.race([child.status, timeout]);
    if (res === "timeout") {
      try {
        child.kill("SIGKILL");
      } catch { /* already gone */ }
      child.status.catch(() => {}); // never awaited
      return { ok: false, detail: `timed out after ${timeoutMs / 1000} s` };
    }
    return { ok: res.code === 0, detail: `exit ${res.code}` };
  } catch (e) {
    return { ok: false, detail: msg(e) };
  } finally {
    clearTimeout(timer);
  }
}

const truncate = (s: string) =>
  s.length > RETRO_OUTPUT_MAX ? `${s.slice(0, RETRO_OUTPUT_MAX)}...` : s;
const msg = (e: unknown) => e instanceof Error ? e.message : String(e);

export interface RetireDeps {
  stateDir: string;
  log: ActionLog;
  registry: SessionRegistry;
  lock: GateLock;
  /** The dispatch lock, taken BEFORE the gate lock. */
  dispatchLock: GateLock;
  /** The tasks of a session, for the reason-1 re-check before the stop; absent = no re-check. */
  tasks?: (session: string) => Promise<TaskView[]>;
  /** Hand a task of the retiring `holder` back to the dispatch queue (the orchestrator `release`). */
  release?: (task: string, holder: string) => Promise<void>;
  runtime?: Pick<RuntimeAdapter, "stop">;
  runHook?: RetroHook;
  read?: (path: string) => Promise<string>;
  /** The open RETIRE action this call executes (its id and session go on the execs). */
  under?: { id: string; session: string };
}

type HookConfig =
  | { kind: "none" }
  | { kind: "path"; path: string }
  | { kind: "invalid"; why: string };

/** policy.json -> the hook; a missing file or key is `none`, anything unusable is `invalid`. */
export async function readRetroHook(
  stateDir: string,
  read: (p: string) => Promise<string> = (p) => Deno.readTextFile(p),
): Promise<HookConfig> {
  let text: string;
  try {
    text = await read(`${stateDir}/${POLICY_FILE}`);
  } catch (e) {
    if (e instanceof Deno.errors.NotFound) return { kind: "none" };
    return { kind: "invalid", why: `policy.json unreadable: ${msg(e)}` };
  }
  let p: unknown;
  try {
    p = JSON.parse(text);
  } catch {
    return { kind: "invalid", why: "policy.json is not valid JSON" };
  }
  if (typeof p !== "object" || p === null || Array.isArray(p)) {
    return { kind: "invalid", why: "policy.json is not an object" };
  }
  const v = (p as Record<string, unknown>)[RETRO_HOOK_KEY];
  if (v === undefined) return { kind: "none" };
  if (typeof v !== "string" || !v.startsWith("/") || v.includes("\0")) {
    return { kind: "invalid", why: `${RETRO_HOOK_KEY} must be an absolute path` };
  }
  return { kind: "path", path: v };
}

const retroCommand = (session: string) => `retrospective ${session}`;
/** Written BEFORE the hook runs: a rerun treats the hook as already run and never starts it again. */
const retroStartedCommand = (session: string) => `retro_started ${session}`;
const retireCommand = (session: string, step: string) => `session retire ${session} ${step}`;

const hasExec = (events: LogEvent[], command: string) =>
  events.some((e) => e.type === "exec" && e.command === command);

/** A claim of the hook younger than this is a retire in progress (the hook timeout + 30 s). */
export const RETRO_CLAIM_TTL_MS = RETRO_HOOK_TIMEOUT_MS + 30_000;

/** The latest `retro_started` of a session: its time and claimant token (absent in an old record). */
function latestClaim(
  events: LogEvent[],
  session: string,
): { at: string; token?: string } | undefined {
  let last: { at: string; token?: string } | undefined;
  for (const e of events) {
    if (e.type !== "exec" || e.command !== retroStartedCommand(session)) continue;
    let token: string | undefined;
    try {
      const t = (JSON.parse(e.detail ?? "") as { token?: unknown }).token;
      if (typeof t === "string") token = t;
    } catch { /* an old record: no token */ }
    last = { at: e.at, token };
  }
  return last;
}

const refuse = (why: string): CommandResult => ({
  code: 1,
  out: [],
  err: [`baton: refused: ${why}; nothing was written`],
  wrote: false,
});

/**
 * Run `f` under the dispatch lock, then the gate lock (the fixed order: see worker_rollover.ts).
 * A lock that cannot be taken is a refusal and `f` does not run.
 */
async function underLocks<T>(
  deps: RetireDeps,
  f: () => Promise<T>,
): Promise<{ ok: true; value: T } | { ok: false; result: CommandResult }> {
  let releaseDispatch: (() => Promise<void>) | undefined;
  let release: (() => Promise<void>) | undefined;
  try {
    try {
      releaseDispatch = await deps.dispatchLock();
    } catch (e) {
      return { ok: false, result: refuse(`the dispatch lock could not be taken (${msg(e)})`) };
    }
    try {
      release = await deps.lock();
    } catch (e) {
      return { ok: false, result: refuse(`the gate lock could not be taken (${msg(e)})`) };
    }
    return { ok: true, value: await f() };
  } finally {
    await release?.().catch(() => {});
    await releaseDispatch?.().catch(() => {});
  }
}

type PhaseA =
  | { done: CommandResult }
  | { hookPath?: string };

export async function runRetire(deps: RetireDeps, id: string): Promise<CommandResult> {
  const out: string[] = [];
  const who = { id: deps.under?.id ?? null, session: deps.under?.session ?? "baton" };
  const exec = (command: string, ok: boolean, detail?: string) =>
    deps.log.exec({ ...who, command, ok, detail });
  let wrote = false;
  let hookResult: { ok: boolean; detail: string } | undefined;
  let myToken: string | undefined;

  /**
   * A reason-1 worker that now holds an open task (a dispatch landed before the rollover request
   * was seen) is NOT retired: its task would be orphaned. L6 goes back to `working`, the request is
   * voided and the refusal is recorded. Returns the refusal, or undefined when the retire may go on.
   * Called under the dispatch lock and the gate lock.
   */
  const recheckHeld = async (rec: SessionRecord): Promise<CommandResult | undefined> => {
    if (!deps.tasks) return undefined;
    if (recordedRolloverReason(await deps.log.events(), id) === 2) return undefined;
    let open: number;
    try {
      open = (await deps.tasks(id)).filter((t) => t.state.status !== "Closed").length;
    } catch (e) {
      // not knowing is not a licence to stop it: it keeps its state; a rerun reads again
      return {
        code: 1,
        out,
        err: [`baton: ${id} stays ${rec.state}: its tasks could not be read (${msg(e)}); rerun`],
        wrote,
      };
    }
    if (open === 0) return undefined;
    const why = `${id} now holds ${open} open task(s); retiring it would orphan them`;
    const fresh = await deps.registry.get(id);
    if (fresh && fresh.state !== "working") {
      await deps.registry.upsert({ ...fresh, state: "working" });
    }
    await exec(rolloverCancelCommand(id), true, why);
    await exec(retireCommand(id, "refused"), false, why);
    return {
      code: 1,
      out,
      err: [`baton: refused: ${why}; ${id} is back to working`],
      wrote: true,
    };
  };

  /**
   * A reason-2 worker's open tasks (blocked / deferred included: they keep their status) go back
   * to the dispatch queue through the task store's `release`, each recorded as an exec. A failure
   * keeps the session `retiring`; a rerun finds only the tasks still assigned. Under both locks.
   */
  const releaseHeld = async (): Promise<CommandResult | undefined> => {
    if (!deps.tasks) return undefined;
    if (recordedRolloverReason(await deps.log.events(), id) !== 2) return undefined;
    let open: TaskView[];
    try {
      open = (await deps.tasks(id)).filter((t) => t.state.status !== "Closed");
    } catch (e) {
      return {
        code: 1,
        out,
        err: [`baton: ${id} stays retiring: its tasks could not be read (${msg(e)}); rerun`],
        wrote,
      };
    }
    for (const t of open) {
      if (isParked(t)) {
        // The model's `release` needs an assigned holder; a parked task has none (its `defer`
        // cleared it), so it is not released. Reported, never silent: its `wake_to` still names
        // this session, which `undefer` / an orchestrator re-route must deal with.
        out.push(
          `parked: ${t.id} keeps wake_to=${id} (release needs a holder); not released, needs a re-route`,
        );
        continue;
      }
      try {
        if (!deps.release) throw new Error("no task store to release it to");
        await deps.release(t.id, id);
      } catch (e) {
        await exec(retireCommand(id, `release ${t.id}`), false, msg(e));
        return {
          code: 1,
          out,
          err: [
            `baton: ${id} stays retiring: task ${t.id} could not be released (${msg(e)}); rerun`,
          ],
          wrote: true,
        };
      }
      await exec(retireCommand(id, `release ${t.id}`), true);
      out.push(`released: ${t.id} is back in the dispatch queue`);
      wrote = true;
    }
    return undefined;
  };

  /**
   * The record of an ended orchestrator. Under both locks. Every refusal comes before the first
   * write; a rerun fills only what is missing (S7 retires a predecessor and leaves its stall open).
   */
  const retireOrchestrator = async (rec: SessionRecord): Promise<CommandResult> => {
    const events = await deps.log.events();
    const stall = openStall(events, id);
    if (rec.state === "retired" && !stall) {
      return { code: 0, out: [`ok: ${id} is already retired`], err: [], wrote: false };
    }
    if (rec.state !== "retired") {
      const actions = await deps.log.actions();
      const lastIssued = new Map<string, number>();
      for (const a of actions.values()) {
        if (a.role !== "orchestrator") continue;
        const at = Date.parse(a.issued_at);
        if (at > (lastIssued.get(a.session) ?? -Infinity)) lastIssued.set(a.session, at);
      }
      // with no action of its own there is nothing to say it came before anyone
      const mine = lastIssued.get(id) ?? Infinity;
      const gone = new Set(
        (await deps.registry.list()).filter((r) => isGoneState(r.state)).map((r) => r.id),
      );
      const successor = [...lastIssued]
        .filter(([s, at]) => s !== id && at > mine && !gone.has(s) && !isAdoptedAway(events, s))
        .sort((a, b) => b[1] - a[1])[0]?.[0];
      if (successor === undefined) {
        return refuse(
          `${id} may be the current orchestrator: no other live orchestrator has been issued an ` +
            "action since its last one (run `baton next` as the current orchestrator first)",
        );
      }
      // S8 adopts every other orchestrator INTO day.orch: retired mid-transition it would get all
      // the work back
      const day = await readDay(deps.stateDir);
      if (day.orch === id && !["Running", "Off", "Paused", "Away"].includes(day.phase)) {
        return refuse(`${id} began the day step now at ${day.phase}: finish it first`);
      }
      // Adopted here: the later `next` path needs a day record, which a machine that never started
      // a day does not have. One already handed over (by S8, or by an interrupted run of this) goes
      // to the SAME adopter again, which writes only the closes still missing.
      const adopter = [...adopterSince(events, id).keys()].at(-1);
      let plan;
      try {
        plan = planHandover(events, actions, id);
      } catch (e) {
        return refuse(msg(e));
      }
      await adoptSession(deps.log, id, adopter ?? successor, day.record ?? "session-retire", plan);
      out.push(`adopted: ${adopter ?? successor} has the work of ${id}`);
      await deps.registry.upsert({ ...rec, state: "retired" });
      await exec(retireCommand(id, "retired"), true, "an ended orchestrator");
      out.push(`ok: ${id} is retired`);
    }
    if (stall) {
      const wrote = await deps.log.stall({
        session: id,
        phase: "close",
        since: stall.since,
        resolved: "cleared",
      });
      if (wrote) {
        out.push(`stall: the open stall of ${id} (since ${stall.since}) is closed as cleared`);
      }
    }
    return { code: 0, out, err: [], wrote: true };
  };

  try {
    // Phase A, under the locks: checks, L6 -> retiring, and the decision about the hook. The hook
    // itself runs between the phases, outside every lock.
    const a = await underLocks(deps, async (): Promise<PhaseA> => {
      const rec = await deps.registry.get(id);
      if (!rec) return { done: refuse(`no session ${id} is registered`) };
      if (rec.role === "orchestrator") return { done: await retireOrchestrator(rec) };
      if (rec.role !== "worker") {
        return { done: refuse(`${id} is not a worker or orchestrator session`) };
      }
      if (rec.state === "retired") {
        return { done: { code: 0, out: [`ok: ${id} is already retired`], err: [], wrote: false } };
      }
      if (rec.state !== "rollover_requested" && rec.state !== "retiring") {
        return {
          done: refuse(`worker session ${id} is ${rec.state}, not rollover_requested or retiring`),
        };
      }
      // a young claim of the hook is a retire in progress: this run writes and stops nothing
      {
        const ev = await deps.log.events();
        if (!hasExec(ev, retroCommand(id))) {
          const claim = latestClaim(ev, id);
          if (claim) {
            const age = Date.parse(deps.log.now()) - Date.parse(claim.at);
            if (age < RETRO_CLAIM_TTL_MS) {
              return {
                done: refuse(
                  `a retire of ${id} is in progress (its retrospective hook was claimed ${
                    Math.max(0, Math.round(age / 1000))
                  } s ago)`,
                ),
              };
            }
          }
        }
      }
      const held = await recheckHeld(rec);
      if (held) return { done: held };
      // 1. L6 -> retiring
      if (rec.state === "rollover_requested") {
        await deps.registry.upsert({ ...rec, state: "retiring" });
        await exec(retireCommand(id, "retiring"), true);
        wrote = true;
      }
      // 2. the retrospective hook point (once per session: a rerun never repeats a started one)
      const events = await deps.log.events();
      if (hasExec(events, retroCommand(id))) return {};
      if (hasExec(events, retroStartedCommand(id))) {
        // abandoned (older than the hook's timeout plus a margin): NOT run again
        await exec(
          retroCommand(id),
          false,
          "the hook was started by an earlier run; its outcome was not recorded",
        );
        out.push("retrospective: started by an earlier run (not run again)");
        wrote = true;
        return {};
      }
      const cfg = await readRetroHook(deps.stateDir, deps.read);
      if (cfg.kind === "none") {
        await exec(retroCommand(id), true, "retrospective: not configured");
        out.push("retrospective: not configured");
      } else if (cfg.kind === "invalid") {
        await exec(retroCommand(id), false, cfg.why);
        out.push(`retrospective: not run (${cfg.why}); the retire goes on`);
      } else if (!deps.runHook) {
        await exec(retroCommand(id), false, "no hook runner is available");
        out.push("retrospective: not run (no hook runner); the retire goes on");
      } else {
        myToken = crypto.randomUUID();
        await exec(
          retroStartedCommand(id),
          true,
          JSON.stringify({ token: myToken, path: cfg.path }),
        );
        wrote = true;
        return { hookPath: cfg.path };
      }
      wrote = true;
      return {};
    });
    if (!a.ok) return a.result;
    if ("done" in a.value) return a.value.done;

    // Between the phases, no lock held: the hook (a failing or hanging one never blocks others).
    if (a.value.hookPath !== undefined) {
      let r: { ok: boolean; detail: string };
      try {
        r = await deps.runHook!(a.value.hookPath, id);
      } catch (e) {
        r = { ok: false, detail: msg(e) };
      }
      // recorded in phase B below, under the locks
      hookResult = r;
    }

    // Phase B, under the locks again: the hook's record, the stop, L6 -> retired.
    const b = await underLocks(deps, async (): Promise<CommandResult> => {
      if (hookResult) {
        // the outcome is recorded only while this run's claim is still the latest one
        const ev = await deps.log.events();
        if (hasExec(ev, retroCommand(id)) || latestClaim(ev, id)?.token !== myToken) {
          return {
            code: 1,
            out,
            err: [
              `baton: the retire of ${id} was superseded by a later run; nothing more was written`,
            ],
            wrote,
          };
        }
        await exec(retroCommand(id), hookResult.ok, truncate(hookResult.detail));
        out.push(
          hookResult.ok
            ? "retrospective: hook ran"
            : `retrospective: hook failed (${truncate(hookResult.detail)}); the retire goes on`,
        );
        wrote = true;
      }
      const rec = await deps.registry.get(id);
      if (!rec) return refuse(`session ${id} is gone from the registry`);
      if (rec.state === "retired") {
        return { code: 0, out: [`ok: ${id} is already retired`], err: [], wrote };
      }
      if (rec.state !== "retiring") {
        return {
          code: 1,
          out,
          err: [`baton: ${id} is ${rec.state}, not retiring; the retire stops here`],
          wrote,
        };
      }
      // the window of the hook let a task in: checked again before the stop
      const held = await recheckHeld(rec);
      if (held) return held;
      // a near-context (reason 2) worker may still hold open tasks: back to the dispatch queue
      const failed = await releaseHeld();
      if (failed) return failed;
      // 3. the adapter's stop (confirm absent); a self-registered session has no handle to stop
      if (!rec.handle) {
        if (!hasExec(await deps.log.events(), retireCommand(id, "stop skipped"))) {
          await exec(
            retireCommand(id, "stop skipped"),
            true,
            "no runtime handle (self-registered)",
          );
          wrote = true;
        }
        out.push("stop: skipped (no runtime handle: baton did not create the session)");
      } else {
        if (!deps.runtime) {
          return {
            code: 1,
            out,
            err: [`baton: ${id} stays retiring: no runtime adapter to stop it; rerun`],
            wrote,
          };
        }
        try {
          await deps.runtime.stop(rec.handle);
        } catch (e) {
          await exec(retireCommand(id, "stop"), false, msg(e));
          return {
            code: 1,
            out,
            err: [`baton: ${id} stays retiring: the stop failed (${msg(e)}); rerun`],
            wrote: true,
          };
        }
        await exec(retireCommand(id, "stop"), true);
        out.push("stop: confirmed");
        wrote = true;
      }
      // 4. L6 -> retired (re-read: the record may have been rewritten since)
      const now = await deps.registry.get(id);
      if (now && now.state !== "retired") await deps.registry.upsert({ ...now, state: "retired" });
      await exec(retireCommand(id, "retired"), true);
      out.push(`ok: ${id} is retired`);
      return { code: 0, out, err: [], wrote: true };
    });
    return b.ok ? b.value : b.result;
  } catch (e) {
    return {
      code: 1,
      out,
      err: [`baton: session retire failed: ${msg(e)}; ${id} keeps its recorded state, rerun`],
      wrote,
    };
  }
}
