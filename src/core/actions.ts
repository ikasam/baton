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
  // `judge`: the LLM step of the ladder (spec §3.5 step 3): `task` is the scene id, the accepted
  // results are its closed answer set plus `none_of_these`.
  | ({ kind: "WORK"; task: string; judge?: boolean } & Common)
  | ({ kind: "WAIT"; source: string } & Common)
  | ({ kind: "STOP"; reason: StopReason } & Common)
  // Kinds that later children issue; shape fixed here so the union is closed.
  | (
    & { kind: "PLAN" | "CLOSE_EPIC" | "WRITE" | "ASK" | "RECEIVE"; target: string }
    & Common
  )
  // RULE_REVIEW: `target` is the gate id, or (`judge`) the id of the `WORK judge` action.
  | ({ kind: "RULE_REVIEW"; target: string; judge?: boolean } & Common)
  // DISPATCH: `target` is the task, `to` the worker session that receives it.
  | ({ kind: "DISPATCH"; target: string; to: string } & Common)
  | ({ kind: "MERGE" | "REPORT"; target: string } & Common)
  // ROLLOVER of a worker carries its predicate `reason` (spec §3.2: 1 nothing held, 2 context near);
  // the orchestrator's has none. RETIRE's `target` is the worker session to retire.
  | ({ kind: "ROLLOVER" | "RETIRE"; reason?: 1 | 2; target?: string } & Common);

/** Result tokens of RECEIVE (spec §3.3); `answer:<gate>` and `comment:<task>` are patterns. */
export const RECEIVE_ACCEPTS = [
  "new_request",
  "away",
  "return",
  "pause",
  "resume",
  "day_end",
  "answer:<gate>",
  "comment:<task>",
  "other",
];

/** True when `result` is one of the values the action accepts. */
export function acceptsResult(action: Pick<Action, "accepts">, result: string): boolean {
  for (const a of action.accepts) {
    if (a === result) return true;
    // A pattern `<prefix><name>` (`blocked:<task>`, `answer:<gate>`, `comment:<task>`).
    const open = a.indexOf(":<");
    if (open > 0 && a.endsWith(">")) {
      const prefix = a.slice(0, open + 1);
      if (result.startsWith(prefix) && result.length > prefix.length) return true;
    }
  }
  return false;
}

/** Actions that end the agent's turn: no `done` is required. */
export function isTurnEnd(a: Action): boolean {
  return a.kind === "WAIT" || a.kind === "STOP";
}
