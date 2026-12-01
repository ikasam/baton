import { assertEquals } from "./deps.ts";
import {
  blocksNewDecision,
  nextIssuedExcludingSystem,
  pendingReview,
  type ReviewEvent,
} from "../src/core/review.ts";
import type { ActionKind } from "../src/core/actions.ts";

const at = (m: number) =>
  new Date(Date.parse("2026-12-01T00:00:00.000Z") + m * 60_000).toISOString();

const issued = (
  id: string,
  session: string,
  m: number,
  kind: ActionKind,
  detail?: string,
): ReviewEvent => ({
  type: "issued",
  id,
  role: "orchestrator",
  session,
  kind,
  ...(detail ? { detail } : {}),
  commands: [],
  accepts: [],
  input: null,
  issued_at: at(m),
});
const done = (id: string, m: number): ReviewEvent => ({
  type: "done",
  id,
  done_at: at(m),
  result: "x",
});
const answer = (gate: string, session: string, m: number): ReviewEvent => ({
  type: "receive_ref",
  action: "r",
  session,
  turn: "t",
  ref_kind: "answer",
  target: gate,
  at: at(m),
});

Deno.test("review: a judge done is pending until its RULE_REVIEW is done", () => {
  const ev: ReviewEvent[] = [issued("j", "o1", 1, "WORK", "judge")];
  assertEquals(pendingReview(ev), [], "judging, not yet answered");
  ev.push(done("j", 2));
  assertEquals(pendingReview(ev).map((p) => p.ref), ["judge:j"]);
  assertEquals(blocksNewDecision(ev), true);
  ev.push(issued("rr", "o1", 3, "RULE_REVIEW", "judge:j"));
  assertEquals(blocksNewDecision(ev), true, "issued is not done");
  ev.push(done("rr", 4));
  assertEquals(pendingReview(ev), []);
  assertEquals(blocksNewDecision(ev), false);
});

Deno.test("review: a gate answer (receive_ref or close event) is pending; both for one gate count once", () => {
  const ev: ReviewEvent[] = [answer("g1", "o1", 1)];
  assertEquals(pendingReview(ev).map((p) => p.ref), ["gate:g1"]);
  ev.push({
    type: "gate_closed",
    gate: "g1",
    session: "o1",
    token: "A",
    actor: "user",
    source: "baton",
    at: at(2),
  });
  assertEquals(pendingReview(ev).length, 1);
  ev.push(issued("rr", "o1", 3, "RULE_REVIEW", "gate:g1"), done("rr", 4));
  assertEquals(pendingReview(ev), []);
  // a comment is not a gate answer
  assertEquals(
    pendingReview([{ ...(answer("t", "o1", 1) as object), ref_kind: "comment" } as ReviewEvent]),
    [],
  );
});

Deno.test("review: a review for another decision does not clear it; one without detail clears the oldest of its session", () => {
  const ev: ReviewEvent[] = [
    answer("g1", "o1", 1),
    answer("g2", "o2", 2),
    issued("rr", "o1", 3, "RULE_REVIEW", "gate:g2"),
    done("rr", 4),
  ];
  assertEquals(pendingReview(ev).map((p) => p.ref), ["gate:g1"]);
  ev.push(issued("rr2", "o1", 5, "RULE_REVIEW"), done("rr2", 6));
  assertEquals(pendingReview(ev).map((p) => p.ref), []);
  // a RULE_REVIEW done before the decision existed clears nothing later
  const early: ReviewEvent[] = [
    issued("rr", "o1", 1, "RULE_REVIEW", "gate:g9"),
    done("rr", 2),
    answer("g9", "o1", 3),
  ];
  assertEquals(pendingReview(early).map((p) => p.ref), ["gate:g9"]);
  assertEquals(blocksNewDecision(early, "o1"), true);
  assertEquals(blocksNewDecision(early, "o2"), false, "per session");
});

Deno.test("review: nextIssuedExcludingSystem skips RECEIVE, STOP and WAIT", () => {
  const ev: ReviewEvent[] = [
    issued("j", "o1", 1, "WORK", "judge"),
    issued("w", "o1", 2, "WAIT"),
    issued("rc", "o1", 3, "RECEIVE"),
    issued("st", "o1", 4, "STOP"),
    issued("other", "o2", 5, "RULE_REVIEW"),
    issued("rr", "o1", 6, "RULE_REVIEW", "judge:j"),
    issued("run", "o1", 7, "RUN"),
  ];
  assertEquals(nextIssuedExcludingSystem(ev, "o1", at(1))?.id, "rr");
  assertEquals(nextIssuedExcludingSystem(ev, "o1", at(6))?.id, "run");
  assertEquals(nextIssuedExcludingSystem(ev, "o1", at(7)), undefined);
  assertEquals(nextIssuedExcludingSystem(ev, "o3", at(0)), undefined);
  // strictly after, and the earliest by time even when logged out of order
  const out: ReviewEvent[] = [issued("b", "o1", 9, "RUN"), issued("a", "o1", 8, "WORK")];
  assertEquals(nextIssuedExcludingSystem(out, "o1", at(1))?.id, "a");
});

Deno.test("review: r10NoJudgment counts a RULE_REVIEW after an intervening RECEIVE/STOP/WAIT", async () => {
  const { r10NoJudgment } = await import("../src/report/metrics.ts");
  const base: ReviewEvent[] = [
    issued("j", "o1", 1, "WORK", "judge"),
    issued("rc", "o1", 2, "RECEIVE"),
    issued("w", "o1", 3, "WAIT"),
  ];
  const ok = r10NoJudgment([], [...base, issued("rr", "o1", 4, "RULE_REVIEW")] as never, {
    hasRule: () => false,
  });
  assertEquals(ok.judgmentsWithoutRuleReview, 0);
  const bad = r10NoJudgment([], [...base, issued("x", "o1", 4, "RUN")] as never, {
    hasRule: () => false,
  });
  assertEquals(bad.judgmentsWithoutRuleReview, 1);
});
