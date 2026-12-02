// The orchestrator rollover flag and the threshold evidence (spec 3.2 "Orchestrator", O2; model
// spec/lifecycle.fsl `set_flag`, `orch_threshold`, `orch_rollover_done`).
//
// ## The flag
// `<state dir>/policy.json`, key `orchestrator_midday_rollover`: `"prohibited"` | `"allowed"`.
// FOR DECISIONS a missing or malformed file, a missing key or any other value is `prohibited` (the
// fail-closed side; the report keeps `unknown` for those cases, src/report/report.ts, unchanged).
//
// ## The threshold evidence (an INPUT, like the worker's context evidence)
// `<state dir>/rollover-evidence.json`, written by whatever observes the harness (an evaluator, a
// statusline hook, the human). baton never produces it:
//
//   { "threshold_reached": true | false, "observed_at": "<ISO time>" }
//   { "context_fraction": 0..1,          "observed_at": "<ISO time>" }   (reached at >= 0.8)
//
// `threshold_reached` wins when both are present. A missing file, unparseable JSON, a wrong type, an
// out-of-range fraction, no `observed_at`, or a reading older than 15 minutes (on the injected clock)
// is UNKNOWN: unknown never sets `rpend` and never starts a rollover (the same rule as the worker's
// missing context evidence). 0.8 and 15 minutes are baton settings, not spec numbers.
//
// ## What a reached threshold does (only the writing `next` of the orchestrator, phase `running`,
// no lifecycle stop, under the ONE gate lock)
//   prohibited -> `rpend` = true in day.json (once); the orchestrator keeps issuing work; the
//                 successor is started at the next day start (S7).
//   allowed    -> the machine enters RollingOver; the orchestrator is issued a ROLLOVER whose printed
//                 line is `baton day rollover --record <id>` (the model's `orch_rollover_done`).
//                 R12's spacing and daily limit do not apply now (O2).

import type { Flag } from "../core/lifecycle.ts";
import type { ActionLog, Clock } from "../log/actions.ts";
import type { GateLock } from "../request/gate_flow.ts";
import { planHandover } from "./adoption.ts";
import { basicFacts } from "./basic.ts";
import { legalPhase } from "./projection.ts";
import { readDay, writeDay } from "./state.ts";

export const POLICY_FILE = "policy.json";
export const ROLLOVER_EVIDENCE_FILE = "rollover-evidence.json";
export const ROLLOVER_EVIDENCE_MAX_AGE_MS = 15 * 60_000;
/** A baton setting (not a spec number): a `context_fraction` at or above it is the threshold. */
export const ORCH_NEAR_FRACTION = 0.8;

type Read = (path: string) => Promise<string>;
const defaultRead: Read = (p) => Deno.readTextFile(p);

/** The flag as decisions read it: anything but the exact string `allowed` is Prohibited. */
export async function readFlag(stateDir: string, read: Read = defaultRead): Promise<Flag> {
  try {
    const p = JSON.parse(await read(`${stateDir}/${POLICY_FILE}`));
    if (
      typeof p === "object" && p !== null && !Array.isArray(p) &&
      (p as Record<string, unknown>).orchestrator_midday_rollover === "allowed"
    ) return "Allowed";
  } catch { /* missing or malformed: prohibited */ }
  return "Prohibited";
}

export type Evidence =
  | { known: true; reached: boolean; observedAt: string }
  | { known: false; reason: string };

const unknown = (reason: string): Evidence => ({ known: false, reason });

/** Parse the text of rollover-evidence.json; pure. */
export function parseEvidence(text: string, now: Date): Evidence {
  let o: unknown;
  try {
    o = JSON.parse(text);
  } catch {
    return unknown("rollover-evidence.json is not valid JSON");
  }
  if (typeof o !== "object" || o === null || Array.isArray(o)) {
    return unknown("rollover-evidence.json is not an object");
  }
  const r = o as Record<string, unknown>;
  if (typeof r.observed_at !== "string" || Number.isNaN(Date.parse(r.observed_at))) {
    return unknown("rollover-evidence.json: observed_at is not an ISO time");
  }
  const age = now.getTime() - Date.parse(r.observed_at);
  if (age < 0) {
    return unknown("rollover evidence is dated in the future (the clocks disagree): not trusted");
  }
  if (age > ROLLOVER_EVIDENCE_MAX_AGE_MS) {
    return unknown(`rollover evidence is stale (${Math.round(age / 60_000)} min old)`);
  }
  if (typeof r.threshold_reached === "boolean") {
    return { known: true, reached: r.threshold_reached, observedAt: r.observed_at };
  }
  if (r.threshold_reached !== undefined) {
    return unknown("rollover-evidence.json: threshold_reached must be a boolean");
  }
  if (
    typeof r.context_fraction === "number" && r.context_fraction >= 0 && r.context_fraction <= 1
  ) {
    return {
      known: true,
      reached: r.context_fraction >= ORCH_NEAR_FRACTION,
      observedAt: r.observed_at,
    };
  }
  return unknown(
    "rollover-evidence.json: needs threshold_reached (boolean) or context_fraction (0..1)",
  );
}

/** Read the evidence; a missing or unreadable file is UNKNOWN, never an error. */
export async function readEvidence(
  stateDir: string,
  now: Date,
  read: Read = defaultRead,
): Promise<Evidence> {
  let text: string;
  try {
    text = await read(`${stateDir}/${ROLLOVER_EVIDENCE_FILE}`);
  } catch (e) {
    return unknown(
      e instanceof Deno.errors.NotFound
        ? "no rollover-evidence.json"
        : `rollover-evidence.json unreadable: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
  return parseEvidence(text, now);
}

export interface ThresholdDeps {
  stateDir: string;
  log: ActionLog;
  clock: Clock;
  lock?: GateLock;
  newUuid?(): string;
  read?: Read;
}

export type ThresholdOutcome =
  | { kind: "none"; why: string }
  | { kind: "rpend_set" }
  | { kind: "rollover"; record: string }
  | { kind: "error"; why: string };

/**
 * The orchestrator's threshold, evaluated by its WRITING `next` after RECEIVE and the day step were
 * decided and with no stop active. Under the gate lock the day state is re-read; only phase
 * `Running` is eligible. Every transition is checked against the verified port (`orch_threshold`).
 */
export async function checkThreshold(
  deps: ThresholdDeps,
  session: string,
): Promise<ThresholdOutcome> {
  const evidence = await readEvidence(deps.stateDir, deps.clock(), deps.read);
  if (!evidence.known) return { kind: "none", why: evidence.reason };
  if (!evidence.reached) return { kind: "none", why: "below the threshold" };
  let release: (() => Promise<void>) | undefined;
  try {
    if (deps.lock) release = await deps.lock();
    const day = await readDay(deps.stateDir);
    if (day.phase !== "Running") return { kind: "none", why: `the machine is at ${day.phase}` };
    // A reading from before the last day start / rollover observed the PREVIOUS session: it says
    // nothing about this one (whatever writes the evidence writes a new reading for the successor).
    if (day.begun_at && Date.parse(evidence.observedAt) < Date.parse(day.begun_at)) {
      return { kind: "none", why: "the evidence predates the last day start or rollover" };
    }
    const flag = await readFlag(deps.stateDir, deps.read);
    const legal = legalPhase(await basicFacts(deps.stateDir, day, { flag }), "orch_threshold");
    if (!legal.ok) return { kind: "none", why: legal.reason };
    const now = deps.log.now();
    if (legal.state.phase === "RollingOver") {
      // The successor adopts this session's work (src/day/adoption.ts): a rollover is not issued
      // while that cannot be done truthfully (a partial effect under an open action). Fail closed
      // as S8 does: a REPORT (once per reason), the machine STAYS Running, a later `next` retries.
      try {
        planHandover(await deps.log.events(), await deps.log.actions(), session);
      } catch (e) {
        const why = e instanceof Error ? e.message : String(e);
        const command = `REPORT rollover_refused ${session}`;
        const seen = (await deps.log.events()).some((x) =>
          x.type === "exec" && x.command === command && x.detail === why
        );
        if (!seen) await deps.log.exec({ id: null, session, command, ok: false, detail: why });
        return { kind: "error", why: `the rollover is not issued: ${why}` };
      }
      const record = (deps.newUuid ?? (() => crypto.randomUUID()))();
      await deps.log.exec({
        id: null,
        session,
        command: `day rollover ${record} enter`,
        ok: true,
        detail: `flag allowed, evidence observed ${evidence.observedAt}`,
      });
      await writeDay(deps.stateDir, {
        ...day,
        phase: "RollingOver",
        record,
        orch: session,
        begun_at: now,
        failed: null,
      });
      return { kind: "rollover", record };
    }
    if (day.rpend) return { kind: "none", why: "the rollover is already pending (rpend)" };
    await deps.log.exec({
      id: null,
      session,
      command: "day rollover rpend",
      ok: true,
      detail:
        `flag prohibited: the successor starts at the next day start; evidence observed ${evidence.observedAt}`,
    });
    await writeDay(deps.stateDir, { ...day, rpend: legal.state.rpend });
    return { kind: "rpend_set" };
  } catch (e) {
    return { kind: "error", why: e instanceof Error ? e.message : String(e) };
  } finally {
    await release?.().catch(() => {});
  }
}
