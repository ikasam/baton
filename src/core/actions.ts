// The closed action set of design spec §3.3. The agent never chooses among
// these: `decide()` returns exactly one. Child 1 issues RUN, WORK, WAIT and
// STOP; the other kinds are part of the type so later children extend the
// union without changing the callers.

export const STOP_REASONS = [
  "epic_done",
  "gate",
  "pr_merge",
  "quota",
  "day_end",
  "away",
] as const;
export type StopReason = typeof STOP_REASONS[number];

export const ACTION_KINDS = [
  "RUN",
  "WORK",
  "PLAN",
  "CLOSE_EPIC",
  "WRITE",
  "ASK",
  "RULE_REVIEW",
  "RECEIVE",
  "DISPATCH",
  "MERGE",
  "REPORT",
  "WAIT",
  "ROLLOVER",
  "RETIRE",
  "STOP",
] as const;
export type ActionKind = typeof ACTION_KINDS[number];

/** Result tokens. `blocked:<task>` is written with a placeholder in `accepts`. */
export const RESULT_BLOCKED_PREFIX = "blocked:";

interface Common {
  /** Exact command lines the agent runs (RUN) or may run (WORK). */
  commands: string[];
  /** Accepted `--result` values; `blocked:<task>` stands for the pattern. */
  accepts: string[];
}

export type Action =
  | ({ kind: "RUN"; task: string } & Common)
  | ({ kind: "WORK"; task: string } & Common)
  | ({ kind: "WAIT"; source: string } & Common)
  | ({ kind: "STOP"; reason: StopReason } & Common)
  // Kinds that later children issue; shape fixed here so the union is closed.
  | (
    & { kind: "PLAN" | "CLOSE_EPIC" | "WRITE" | "ASK" | "RULE_REVIEW" | "RECEIVE"; target: string }
    & Common
  )
  | ({ kind: "DISPATCH" | "MERGE" | "REPORT"; target: string } & Common)
  | ({ kind: "ROLLOVER" | "RETIRE" } & Common);

/** True when `result` is one of the values the action accepts. */
export function acceptsResult(action: Pick<Action, "accepts">, result: string): boolean {
  for (const a of action.accepts) {
    if (a === result) return true;
    if (a === `${RESULT_BLOCKED_PREFIX}<task>`) {
      if (
        result.startsWith(RESULT_BLOCKED_PREFIX) && result.length > RESULT_BLOCKED_PREFIX.length
      ) {
        return true;
      }
    }
  }
  return false;
}

/** Actions that end the agent's turn: no `done` is required. */
export function isTurnEnd(a: Action): boolean {
  return a.kind === "WAIT" || a.kind === "STOP";
}
