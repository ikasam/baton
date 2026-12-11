// Who may accept or reject a request (gate bt-4th, answer A): a real request only the user, through
// the `userActors` of dispatch-policy.json; a test-marked request (see `isTestRequest`) also the
// orchestrator, and only with `--test`, recorded as not the user's acceptance. Pure.

import { isTestRequest } from "./fields.ts";

/** The actor name the orchestrator acts under. */
export const ORCHESTRATOR_ACTOR = "orchestrator";

export type AcceptanceDecision =
  | {
    ok: true; /** The decision is not the user's (a test request, by the orchestrator). */
    test: boolean;
  }
  | { ok: false; reason: string };

export function mayDecide(input: {
  criteria: string;
  by: string;
  userActors: readonly string[];
  test: boolean;
}): AcceptanceDecision {
  const { by, test } = input;
  if (by.trim() === "" || by.trim() !== by) return { ok: false, reason: "--by is required" };
  if (input.userActors.includes(by)) {
    if (test) return { ok: false, reason: "--test is for the orchestrator, not for the user" };
    return { ok: true, test: false };
  }
  if (by === ORCHESTRATOR_ACTOR) {
    if (!test) {
      return {
        ok: false,
        reason: "the orchestrator may decide only a test request, and only with --test",
      };
    }
    if (!isTestRequest(input.criteria)) {
      return { ok: false, reason: "this request is not marked as a test request" };
    }
    return { ok: true, test: true };
  }
  return {
    ok: false,
    reason: input.userActors.length === 0
      ? "no user actor is configured (userActors of dispatch-policy.json or --user-actor)"
      : `${by} is not a user actor`,
  };
}
