// RECEIVE (spec §3.3, §3.5): how user chat reaches the machine. Pure parts only: which human turn
// gets a RECEIVE, what a classification token means, and the file a `new_request` carries.
//
// Classification ladder (§3.5): rule store -> Jev -> LLM -> gate. Only the LLM step (the token
// the agent reports) exists in this build.
// TODO(child 6): rule-store lookup and the Jev port run before the RECEIVE is issued; a hit
//   classifies the turn without issuing RECEIVE. `other` then goes to the gate template (ASK).

import { type Action, RECEIVE_ACCEPTS } from "../core/actions.ts";
import { isRfc3339, safeTitle } from "./fields.ts";

/** A human turn as the audit recorded it (`human_turn` record of audit.jsonl). */
export interface HumanTurn {
  /** The audit record key: the id every reference uses. */
  id: string;
  /** The session the turn was typed in: its owner (R15). */
  session: string;
  at: string;
}

export interface ReceiveView {
  /** The acting session: only its own turns are its to receive. */
  session: string;
  turns: HumanTurn[];
  /** Turn ids already referenced by an issued RECEIVE or a recorded classification. */
  referenced: ReadonlySet<string>;
  /**
   * The session names whose turns are the acting session's to receive: itself and the sessions
   * whose work it adopted (src/log/adopt.ts). Absent: only the acting session's own.
   */
  sessions?: ReadonlySet<string>;
}

/**
 * The first (earliest, then by id) human turn of the session that no action references, as a
 * RECEIVE; null when there is none. Once issued the action references the turn (L1 `refs`), so it
 * is issued once.
 */
export function decideReceive(view: ReceiveView): Action | null {
  const open = view.turns
    .filter((t) =>
      (view.sessions ? view.sessions.has(t.session) : t.session === view.session) &&
      !view.referenced.has(t.id)
    )
    .sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const turn = open[0];
  if (!turn) return null;
  return {
    kind: "RECEIVE",
    target: turn.id,
    commands: [],
    accepts: RECEIVE_ACCEPTS,
  };
}

export type ReceiveToken =
  | { kind: "new_request" | "away" | "return" | "pause" | "resume" | "day_end" | "other" }
  | { kind: "answer"; gate: string }
  | { kind: "comment"; task: string };

/** Parse a result token of RECEIVE; undefined when it is none of the closed set. */
export function parseReceiveToken(result: string): ReceiveToken | undefined {
  if (
    result === "new_request" || result === "away" || result === "return" || result === "pause" ||
    result === "resume" || result === "day_end" || result === "other"
  ) return { kind: result };
  const m = /^(answer|comment):(.+)$/.exec(result);
  if (!m) return undefined;
  return m[1] === "answer" ? { kind: "answer", gate: m[2] } : { kind: "comment", task: m[2] };
}

/** What the agent fills for a `new_request`: the fixed fields of the request (spec §1, §3.3). */
export interface NewRequestFile {
  criteria: string;
  /** RFC 3339 date-time. */
  due: string;
  /** Defaults to the first line of the criteria. */
  title: string;
}

export const MAX_CRITERIA_CHARS = 4000;

/** `'...'` shell quoting that survives quotes and newlines in `s`. */
export const shellQuote = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;

/**
 * The inline command a RECEIVE new_request is reported with. `--criteria=<quoted>` (one word) so
 * a criteria starting with `-` is not read as a flag. A `baton done` call is self-matched by audit.
 */
export function newRequestCommand(
  actionId: string,
  criteria: string,
  due: string,
  dirFlags = "",
): string {
  return `baton done ${actionId} --result new_request --criteria=${shellQuote(criteria)} ` +
    `--due ${shellQuote(due)}${dirFlags}`;
}

export type NewRequestParse =
  | { ok: true; value: NewRequestFile }
  | { ok: false; reason: string };

export function parseNewRequestFile(text: string): NewRequestParse {
  let o: unknown;
  try {
    o = JSON.parse(text);
  } catch {
    return { ok: false, reason: "the new_request file is not JSON" };
  }
  if (typeof o !== "object" || o === null || Array.isArray(o)) {
    return { ok: false, reason: "the new_request file must be a JSON object" };
  }
  const r = o as Record<string, unknown>;
  if (typeof r.criteria !== "string" || r.criteria.trim() === "") {
    return { ok: false, reason: "new_request needs a non-empty string `criteria`" };
  }
  if (r.criteria.length > MAX_CRITERIA_CHARS) {
    return { ok: false, reason: `criteria is longer than ${MAX_CRITERIA_CHARS} characters` };
  }
  if (typeof r.due !== "string" || !isRfc3339(r.due)) {
    return {
      ok: false,
      reason: "new_request needs `due` as an RFC 3339 date-time with an explicit zone " +
        "(e.g. 2026-12-05T18:00:00+09:00 or ...Z); date-only and zone-less values are refused",
    };
  }
  if (r.title !== undefined && typeof r.title !== "string") {
    return { ok: false, reason: "`title` must be a string" };
  }
  const title = safeTitle(
    (r.title as string | undefined)?.trim() || r.criteria.trim().split("\n")[0].slice(0, 80),
  );
  return { ok: true, value: { criteria: r.criteria, due: r.due, title } };
}
