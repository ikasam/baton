// The Jev port (spec §3.5 step 4, R9): an interface, NOT an implementation of Jev. baton never
// calls a real classifier; the default adapter answers `unavailable`. This module decides whether
// the port may be asked at all (config, profile, kind), what it may be told (sanitized, capped
// facts), and how its score maps to yes / no / pass. Every call that reaches this far and was not
// `off` is recorded as an L1 `jev` event.

import { textHash } from "../audit/hash.ts";
import { forbiddenReason } from "../core/sanitize.ts";
import type { ActionLog } from "../log/actions.ts";
import { kindOf } from "../rules/kinds.ts";

export type JevAnswer = { score: number } | { unavailable: string };

export interface JevPort {
  /** `kind` is a decision kind name; `facts` are short, already sanitized snippets. */
  classify(req: { kind: string; facts: Record<string, string> }): Promise<JevAnswer>;
}

/** The default adapter: no real Jev call is made anywhere in baton. */
export const unavailableJevPort: JevPort = {
  classify: () => Promise.resolve({ unavailable: "no Jev adapter is installed" }),
};

export interface Thresholds {
  lower: number;
  upper: number;
}

export interface JevConfig {
  /** True only for a well-formed file that turns Jev on (and, for `work`, is approved). */
  on: boolean;
  /** Kinds with a valid {lower, upper}. */
  kinds: Readonly<Record<string, Thresholds>>;
}

export const JEV_OFF: JevConfig = { on: false, kinds: {} };

/** Per-field and whole-call caps for the facts handed to the port. */
export const MAX_FACT_LENGTH = 300;
export const MAX_FACT_COUNT = 16;
export const MAX_FACT_NAME = 64;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Parse a jev.json value. Anything not exactly well-formed turns Jev OFF (fail closed). A missing
 * `profile` means personal; a `work` profile is OFF unless `workApproved` is true (R9). An invalid
 * per-kind entry drops that kind only.
 */
export function parseJevConfig(raw: unknown): JevConfig {
  if (!isRecord(raw)) return JEV_OFF;
  if (raw.enabled !== true) return JEV_OFF;
  const profile = raw.profile === undefined ? "personal" : raw.profile;
  if (profile !== "personal" && profile !== "work") return JEV_OFF;
  if (raw.workApproved !== undefined && typeof raw.workApproved !== "boolean") return JEV_OFF;
  if (profile === "work" && raw.workApproved !== true) return JEV_OFF;
  if (!isRecord(raw.kinds)) return JEV_OFF;
  const kinds: Record<string, Thresholds> = {};
  for (const [name, t] of Object.entries(raw.kinds)) {
    if (!isRecord(t)) continue;
    const { lower, upper } = t;
    if (
      typeof lower === "number" && typeof upper === "number" && Number.isFinite(lower) &&
      Number.isFinite(upper) && lower >= 0 && upper <= 1 && lower < upper
    ) {
      kinds[name] = { lower, upper };
    }
  }
  return { on: true, kinds };
}

/** Read `<stateDir>/jev.json`; a missing, unreadable or malformed file is OFF. */
export async function loadJevConfig(stateDir: string): Promise<JevConfig> {
  try {
    return parseJevConfig(JSON.parse(await Deno.readTextFile(`${stateDir}/jev.json`)));
  } catch {
    return JEV_OFF;
  }
}

export type JevVerdict = "yes" | "no" | "pass" | "off" | "unavailable";

export interface JevDecision {
  verdict: JevVerdict;
  score?: number;
  thresholds?: Thresholds;
}

export interface JevDeps {
  config: JevConfig;
  port: JevPort;
  log: ActionLog;
  session: string;
  /** Bound on one port call, in ms (default `DEFAULT_JEV_TIMEOUT_MS`). */
  timeoutMs?: number;
}

/** How long the ladder waits for the Jev port before passing on. */
export const DEFAULT_JEV_TIMEOUT_MS = 2000;

export interface JevRequest {
  /** The decision kind NAME (src/rules/kinds.ts). */
  kind: string;
  facts: Record<string, string>;
  /** The precedent key of the scene, or any stable id of the thing being labeled. */
  key: string;
}

/** A kind Jev may ever be asked about: reversible and low risk only. */
export function jevMayDecide(kind: string): boolean {
  return kindOf(kind) === "LowRisk";
}

type Facts = { ok: true; facts: Record<string, string> } | { ok: false; why: string };

/** Cap and check the facts. A field that carries a path or a secret refuses the whole call. */
export function sanitizeFacts(facts: Record<string, string>): Facts {
  const out: Record<string, string> = {};
  const names = Object.keys(facts);
  if (names.length > MAX_FACT_COUNT) return { ok: false, why: "too many facts" };
  for (const name of names.sort()) {
    const v = facts[name];
    if (typeof v !== "string") return { ok: false, why: `fact ${name} is not a string` };
    if (name.length > MAX_FACT_NAME) return { ok: false, why: "a fact name is too long" };
    const bad = forbiddenReason(name) ?? forbiddenReason(v);
    if (bad) return { ok: false, why: `fact ${name} ${bad}` };
    out[name] = v.length > MAX_FACT_LENGTH ? v.slice(0, MAX_FACT_LENGTH) : v;
    // the cap could cut a token in two; check the capped text again
    const again = forbiddenReason(out[name]);
    if (again) return { ok: false, why: `fact ${name} ${again}` };
  }
  return { ok: true, facts: out };
}

/**
 * Ask Jev about a low-risk decision. `off` (nothing asked, nothing recorded): Jev is off, the kind
 * is not LowRisk (Approval, Irreversible and unknown kinds never reach the port, whatever the
 * config says), or the kind has no valid thresholds. Otherwise one `jev` event is recorded. A
 * refused fact set, a port exception or `unavailable` all end as `pass` / `unavailable` (the
 * ladder goes on to the LLM step); the event carries a `note` saying why.
 */
export async function decideWithJev(deps: JevDeps, req: JevRequest): Promise<JevDecision> {
  const { config } = deps;
  if (!config.on || !jevMayDecide(req.kind)) return { verdict: "off" };
  const thresholds = Object.hasOwn(config.kinds, req.kind) ? config.kinds[req.kind] : undefined;
  if (!thresholds) return { verdict: "off" };

  const record = async (
    d: JevDecision,
    factsHash: string,
    note?: string,
    unavailable = false,
  ): Promise<JevDecision> => {
    const verdict = unavailable ? "unavailable" : d.verdict as "yes" | "no" | "pass";
    try {
      await deps.log.jev({
        session: deps.session,
        kind: req.kind,
        key: req.key,
        facts_hash: factsHash,
        ...(d.score !== undefined ? { score: d.score } : {}),
        verdict,
        thresholds,
        ...(note ? { note } : {}),
      });
    } catch {
      /* recording is best effort here; the caller's read path stays write-free on failure */
    }
    return { ...d, thresholds };
  };

  const s = sanitizeFacts(req.facts);
  if (!s.ok) {
    const h = await textHash(JSON.stringify([req.kind, req.key, "refused"]));
    return await record({ verdict: "pass" }, h, `facts refused: ${s.why}`);
  }
  const factsHash = await textHash(JSON.stringify(s.facts));

  let answer: JevAnswer;
  try {
    // A port that never answers must not block `next` / `tick`: after `timeoutMs` the ladder goes
    // on as if the port were unavailable; a late answer is ignored.
    const ms = deps.timeoutMs ?? DEFAULT_JEV_TIMEOUT_MS;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const call = deps.port.classify({ kind: req.kind, facts: s.facts });
    call.catch(() => {}); // a late rejection after the timeout is never an unhandled one
    const late = new Promise<JevAnswer>((resolve) => {
      timer = setTimeout(
        () => resolve({ unavailable: `port timed out after ${ms} ms` }),
        ms,
      );
    });
    try {
      answer = await Promise.race([call, late]);
    } finally {
      clearTimeout(timer);
    }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return await record({ verdict: "pass" }, factsHash, `port error: ${msg.slice(0, 200)}`);
  }
  if (!isRecord(answer)) {
    return await record({ verdict: "pass" }, factsHash, "port answered nothing usable");
  }
  if ("unavailable" in answer) {
    const why = typeof answer.unavailable === "string" ? answer.unavailable : "";
    // the event says `unavailable`; the caller sees `pass` (the ladder goes on)
    return await record({ verdict: "pass" }, factsHash, why.slice(0, 200) || undefined, true);
  }
  const score = (answer as { score?: unknown }).score;
  if (typeof score !== "number" || !Number.isFinite(score) || score < 0 || score > 1) {
    return await record({ verdict: "pass" }, factsHash, "port score is not a number in [0, 1]");
  }
  if (score >= thresholds.upper) return await record({ verdict: "yes", score }, factsHash);
  if (score <= thresholds.lower) return await record({ verdict: "no", score }, factsHash);
  return await record({ verdict: "pass", score }, factsHash);
}
