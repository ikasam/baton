// Usage reading and the throttle decision (spec §1 A, G, K; R7).
//
// `usage.json` in the state dir is written by the evaluator or a later usage collector:
//   { "week_share": 0..1, "five_hour_share": 0..1, "observed_at": "<ISO>" }
// A missing, unparseable, out-of-range or stale (older than 15 minutes on the injected clock)
// reading is `unknown`. `unknown` never throttles and never blocks dispatch.

import { DEFAULT_DISPATCH_POLICY, type DispatchTask, type UsageReading } from "./types.ts";

/** R7 target: weekly share at or above this withholds non-user dispatch. */
export const WEEK_LIMIT = 0.90;
export const USAGE_MAX_AGE_MS = 15 * 60_000;
/** The label of a direct user request (the request task of spec §1). */
export const LABEL_REQUEST = "request";

const unknown = (reason: string): UsageReading => ({ known: false, reason });

/** Parse the text of `usage.json`; pure. */
export function parseUsage(text: string, now: Date): UsageReading {
  let o: unknown;
  try {
    o = JSON.parse(text);
  } catch {
    return unknown("usage.json is not valid JSON");
  }
  if (typeof o !== "object" || o === null || Array.isArray(o)) {
    return unknown("usage.json is not an object");
  }
  const r = o as Record<string, unknown>;
  const share = (v: unknown) => typeof v === "number" && v >= 0 && v <= 1;
  if (!share(r.week_share) || !share(r.five_hour_share)) {
    return unknown("usage.json: week_share and five_hour_share must be numbers in 0..1");
  }
  if (typeof r.observed_at !== "string" || Number.isNaN(Date.parse(r.observed_at))) {
    return unknown("usage.json: observed_at is not an ISO time");
  }
  const age = now.getTime() - Date.parse(r.observed_at);
  if (age > USAGE_MAX_AGE_MS) {
    return unknown(`usage reading is stale (${Math.round(age / 60_000)} min old)`);
  }
  return {
    known: true,
    weekShare: r.week_share as number,
    fiveHourShare: r.five_hour_share as number,
    observedAt: r.observed_at,
  };
}

/** Read `<stateDir>/usage.json`. A missing file is `unknown`, not an error. */
export async function readUsage(
  stateDir: string,
  now: Date,
  read: (path: string) => Promise<string> = (p) => Deno.readTextFile(p),
): Promise<UsageReading> {
  let text: string;
  try {
    text = await read(`${stateDir}/usage.json`);
  } catch (e) {
    if (e instanceof Deno.errors.NotFound) return unknown("no usage.json");
    return unknown(`usage.json unreadable: ${e instanceof Error ? e.message : String(e)}`);
  }
  return parseUsage(text, now);
}

/**
 * True when the task or one of its ancestors is a direct user request (label `request`), or is
 * linked to one (`request_ref`, written by `baton request plan`).
 */
export function fromUserRequest(
  task: Pick<DispatchTask, "labels" | "chain" | "requestLinked">,
): boolean {
  return task.labels.includes(LABEL_REQUEST) || task.requestLinked === true ||
    task.chain.some((a) => a.labels.includes(LABEL_REQUEST) || a.requestLinked === true);
}

export interface Throttle {
  throttled: boolean;
  reason?: string;
}

/**
 * Withhold a NEW dispatch when the week or five-hour share is over its limit, except for work
 * that originates from a direct user request (never throttled: spec A, K, sk-ief1). An unknown
 * reading never throttles.
 */
export function throttle(
  usage: UsageReading,
  task: Pick<DispatchTask, "labels" | "chain">,
  /** A baton setting (policy `fiveHourLimit`), not a spec number. */
  fiveHourLimit: number = DEFAULT_DISPATCH_POLICY.fiveHourLimit,
): Throttle {
  if (!usage.known) return { throttled: false };
  if (fromUserRequest(task)) return { throttled: false };
  if (usage.weekShare >= WEEK_LIMIT) {
    return { throttled: true, reason: `week_share ${usage.weekShare} >= ${WEEK_LIMIT}` };
  }
  if (usage.fiveHourShare >= fiveHourLimit) {
    return {
      throttled: true,
      reason: `five_hour_share ${usage.fiveHourShare} >= ${fiveHourLimit}`,
    };
  }
  return { throttled: false };
}

/** One printable line about the reading (shown by `next`, so `unknown` is never silent). */
export function describeUsage(u: UsageReading): string {
  return u.known
    ? `usage: week ${u.weekShare}, five-hour ${u.fiveHourShare} (observed ${u.observedAt})`
    : `usage: unknown (${u.reason}); dispatch is not throttled`;
}
