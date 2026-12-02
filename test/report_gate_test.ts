// Stage 2c: R4 (gates opened on a precedent hit, re-confirmation), R5 (every answered gate followed
// by a RULE_REVIEW with a result) and the R10(b) `hasRule` wiring, from synthetic L1 events and a
// synthetic rule list. An input that is not observed is `unknown`, never a pass.

import { assertEquals } from "./deps.ts";
import type { IssuedEvent, LogEvent } from "../src/log/actions.ts";
import { judgeKey, judgmentHasRule, rulesAsOf } from "../src/report/facts.ts";
import { r4Precedent, r5Review } from "../src/report/metrics.ts";
import { type Rule, RuleStore } from "../src/rules/store.ts";
import { tempDir } from "./scratch_db.ts";

const at = (min: number) => new Date(Date.UTC(2030, 0, 1, 0, min)).toISOString();
const KEY = "a".repeat(64);
const OTHER = "b".repeat(64);

const issued = (id: string, over: Partial<IssuedEvent>): IssuedEvent => ({
  type: "issued",
  id,
  role: "orchestrator",
  session: "o1",
  kind: "WAIT",
  commands: [],
  accepts: [],
  input: {},
  issued_at: at(1),
  ...over,
});

const rule = (over: Partial<Rule> = {}): Rule => ({
  id: "rule:rr1",
  key: KEY,
  key_text: "kt",
  kind: "k",
  condition: "c",
  scope: "s",
  exceptions: "e",
  outcome: "o",
  source: "gate",
  status: "active",
  created_by: "rr1",
  created_at: at(30),
  ...over,
});

const precedent = (min: number, hit: boolean, action: string | null, key = KEY): LogEvent => ({
  type: "precedent",
  session: "o1",
  action,
  key,
  kind: "k",
  hit,
  at: at(min),
});
const ask = (id: string, min: number, key: string | undefined = KEY): LogEvent =>
  issued(id, {
    kind: "ASK",
    detail: "t",
    input: key ? { ask: { key } } : {},
    issued_at: at(min),
  });
const open = (ask: string | null, gate: string, min: number, ok = true): LogEvent => ({
  type: "exec",
  id: ask,
  session: "o1",
  command: `gate open ${gate}`,
  ok,
  at: at(min),
});

Deno.test("R4: a gate opened after a miss and no rule passes; a hit, a rule, no lookup do not", () => {
  const miss = [precedent(1, false, "k1"), ask("k1", 2), open("k1", "g1", 3)];
  assertEquals(r4Precedent(miss, []).status, "pass");
  // the lookup had a hit: the gate was unnecessary
  const hit = [precedent(1, true, "k1"), ask("k1", 2), open("k1", "g1", 3)];
  const r = r4Precedent(hit, []);
  assertEquals([r.status, r.hitGates], ["fail", ["g1"]]);
  // a lookup hit with action null (the normal hit path) and a gate on the same key from a later ASK
  // that has no lookup of its own is matched to the latest lookup of the key: a hit => fail
  const lateGate = [precedent(1, true, null), ask("k2", 2), open("k2", "g2", 3)];
  assertEquals(r4Precedent(lateGate, []).status, "fail");
  // a lookup of another key does not count
  const wrongKey = [precedent(1, false, "k1", OTHER), ask("k1", 2), open("k1", "g1", 3)];
  assertEquals(r4Precedent(wrongKey, []).status, "unknown");
  // a miss, but an active rule for the key existed when the gate opened: re-confirmation
  const re = r4Precedent(miss, [rule({ created_at: at(2) })]);
  assertEquals([re.status, re.reConfirmed], ["fail", ["g1"]]);
  // a rule written after the gate opened is the gate's own outcome, not a re-confirmation
  assertEquals(r4Precedent(miss, [rule({ created_at: at(30) })]).status, "pass");
  // a rule that was already superseded when the gate opened does not count
  const old = rule({ created_at: at(0), status: "superseded", superseded_at: at(2) });
  assertEquals(r4Precedent(miss, [old]).status, "pass");
});

Deno.test("R4: unobserved inputs are unknown, never pass", () => {
  const base = (): LogEvent[] => [precedent(1, false, "k1"), ask("k1", 2), open("k1", "g1", 3)];
  assertEquals(r4Precedent(base(), []).status, "pass");
  // nothing observed at all
  assertEquals(r4Precedent([], []).status, "unknown");
  // the rule store is unreadable: re-confirmation cannot be checked
  assertEquals(r4Precedent(base(), undefined).status, "unknown");
  // no lookup event for the gate
  assertEquals(r4Precedent(base().filter((e) => e.type !== "precedent"), []).status, "unknown");
  // the ASK action or its key is missing
  assertEquals(r4Precedent(base().filter((e) => e.type !== "issued"), []).status, "unknown");
  assertEquals(
    r4Precedent([precedent(1, false, "k1"), ask("k1", 2, ""), open("k1", "g1", 3)], [])
      .status,
    "unknown",
  );
  // a gate opened by an exec with no action
  assertEquals(r4Precedent([precedent(1, false, "k1"), open(null, "g1", 3)], []).status, "unknown");
  // a failed `gate open` exec is not a gate
  assertEquals(
    r4Precedent([precedent(1, false, "k1"), ask("k1", 2), open("k1", "g1", 3, false)], []).status,
    "pass",
  );
  // a lookup that came after the gate is not "just before it"
  assertEquals(
    r4Precedent([ask("k1", 2), open("k1", "g1", 3), precedent(5, false, "k1")], []).status,
    "unknown",
  );
  // one fail outweighs an unknown
  const mixed = [...base(), precedent(10, true, "k2"), ask("k2", 11), open("k2", "g2", 12)];
  assertEquals(r4Precedent(mixed, undefined).status, "fail");
});

Deno.test("R4: lookups that are all hits and no gate is a pass; no lookup at all is unknown", () => {
  assertEquals(r4Precedent([precedent(1, true, null)], []).status, "pass");
  assertEquals(r4Precedent([precedent(1, true, null)], undefined).status, "pass");
  assertEquals(r4Precedent([], []).status, "unknown");
});

// ---- R5 -----------------------------------------------------------------------------------

const answer = (min: number, gate = "g1"): LogEvent => ({
  type: "receive_ref",
  action: "rcv",
  session: "o1",
  turn: "t3",
  ref_kind: "answer",
  target: gate,
  at: at(min),
});
const closed = (min: number, gate = "g1", source: "baton" | "external" = "baton"): LogEvent => ({
  type: "gate_closed",
  gate,
  session: "o1",
  token: source === "baton" ? "A" : "unknown",
  actor: "user",
  at: at(min),
  source,
});
const review = (id: string, gate: string, min: number): LogEvent =>
  issued(id, { kind: "RULE_REVIEW", detail: `gate:${gate}`, task: gate, issued_at: at(min) });
const done = (id: string, min: number, result: string): LogEvent => ({
  type: "done",
  id,
  done_at: at(min),
  result,
});

Deno.test("R5: every gate close and answer reviewed with a result passes", () => {
  const ok = [answer(5), closed(5), review("r1", "g1", 6), done("r1", 7, "no_rule")];
  const r = r5Review(ok);
  assertEquals([r.status, r.decisions, r.reviewed], ["pass", 1, ["gate:g1"]]);
  // a gate closed outside baton counts the same
  assertEquals(
    r5Review([closed(5, "g2", "external"), review("r2", "g2", 6), done("r2", 7, "rule")])
      .status,
    "pass",
  );
  // two gates, one decision each
  const two = [
    ...ok,
    answer(8, "g2"),
    closed(8, "g2"),
    review("r2", "g2", 9),
    done("r2", 10, "rule"),
  ];
  assertEquals(r5Review(two).decisions, 2);
  assertEquals(r5Review(two).status, "pass");
});

Deno.test("R5: pending is unknown, a skipped review or a result-less one is fail, nothing is unknown", () => {
  // nothing observed
  assertEquals(r5Review([]).status, "unknown");
  // closed, the orchestrator has done nothing since: not yet decidable
  assertEquals(r5Review([closed(5)]).status, "unknown");
  // a RECEIVE / WAIT / STOP after it does not decide it either
  const sys = [
    closed(5),
    issued("w1", { kind: "WAIT", issued_at: at(6) }),
    issued("s1", { kind: "STOP", issued_at: at(7) }),
  ];
  assertEquals(r5Review(sys).status, "unknown");
  // the RULE_REVIEW is issued but not done yet
  assertEquals(r5Review([closed(5), review("r1", "g1", 6)]).status, "unknown");
  // closed, no review, and a later non-system action: the review was skipped
  const skipped = [closed(5), issued("d1", { kind: "DISPATCH", issued_at: at(6) })];
  const r = r5Review(skipped);
  assertEquals([r.status, r.skipped], ["fail", ["gate:g1"]]);
  // the review is done with a result that is neither rule nor no_rule
  assertEquals(r5Review([closed(5), review("r1", "g1", 6), done("r1", 7, "")]).status, "fail");
  // one fail outweighs a pending one
  assertEquals(
    r5Review([...skipped, answer(8, "g2"), closed(8, "g2")]).status,
    "fail",
  );
  // cleared by a RULE_REVIEW that names no decision: cannot be matched
  const noDetail = issued("r1", { kind: "RULE_REVIEW", issued_at: at(6) });
  assertEquals(r5Review([closed(5), noDetail, done("r1", 7, "rule")]).status, "unknown");
});

Deno.test("R5: a decision started while the review was pending fails even when the review completes", () => {
  const rv = [review("r1", "g1", 8), done("r1", 9, "no_rule")];
  const table: { name: string; events: LogEvent[]; status: string; skipped: string[] }[] = [
    {
      name: "normal: gate_closed -> review -> done",
      events: [closed(5), ...rv],
      status: "pass",
      skipped: [],
    },
    {
      name: "gate_closed -> ASK -> review -> done(no_rule)",
      events: [closed(5), issued("a2", { kind: "ASK", detail: "t9", issued_at: at(6) }), ...rv],
      status: "fail",
      skipped: ["gate:g1"],
    },
    {
      name: "gate_closed -> WORK judge -> review -> done",
      events: [closed(5), judge("j9", 6), ...rv],
      status: "fail",
      skipped: ["gate:g1"],
    },
    {
      name: "an answer ref alone opens the window",
      events: [answer(5), issued("a2", { kind: "ASK", detail: "t9", issued_at: at(6) }), ...rv],
      status: "fail",
      skipped: ["gate:g1"],
    },
    {
      name: "RECEIVE / STOP / WAIT in between still pass",
      events: [
        closed(5),
        issued("x1", { kind: "RECEIVE", detail: "t8", issued_at: at(6) }),
        issued("x2", { kind: "STOP", issued_at: at(6) }),
        issued("x3", { kind: "WAIT", issued_at: at(7) }),
        ...rv,
      ],
      status: "pass",
      skipped: [],
    },
    {
      name: "an ASK after the review was ISSUED but before it was DONE still breaks the window",
      events: [
        closed(5),
        review("r1", "g1", 6),
        issued("a2", { kind: "ASK", issued_at: at(7) }),
        done("r1", 9, "rule"),
      ],
      status: "fail",
      skipped: ["gate:g1"],
    },
    {
      name: "an ASK after the review was DONE is a new decision, not a violation",
      events: [
        closed(5),
        review("r1", "g1", 6),
        done("r1", 7, "rule"),
        issued("a2", { kind: "ASK", issued_at: at(8) }),
      ],
      status: "pass",
      skipped: [],
    },
  ];
  for (const t of table) {
    const r = r5Review(t.events);
    assertEquals([r.status, r.skipped], [t.status, t.skipped], t.name);
  }
});

Deno.test("R5: an adopter's actions count only from its adoption time (an unrelated ASK before adopting is not a violation)", () => {
  const adopt = (min: number): LogEvent => ({
    type: "session_adopt",
    from: "o1",
    to: "o2",
    record: "rec",
    at: at(min),
  });
  const base = (): LogEvent[] => [
    closed(1), // under o1
    issued("a-new", { session: "o2", kind: "ASK", detail: "t9", issued_at: at(2) }),
    adopt(3),
    issued("rr", {
      session: "o2",
      kind: "RULE_REVIEW",
      detail: "gate:g1",
      task: "g1",
      issued_at: at(4),
    }),
    done("rr", 5, "no_rule"),
  ];
  // o2's ASK at t2 happened BEFORE it adopted the review at t3: not in this review's window
  const ok = r5Review(base());
  assertEquals([ok.status, ok.skipped], ["pass", []]);
  // the same ASK AFTER the adoption and before the review is done IS a violation
  const bad = r5Review([
    closed(1),
    adopt(3),
    issued("a-late", { session: "o2", kind: "ASK", detail: "t9", issued_at: at(4) }),
    issued("rr", {
      session: "o2",
      kind: "RULE_REVIEW",
      detail: "gate:g1",
      task: "g1",
      issued_at: at(5),
    }),
    done("rr", 6, "no_rule"),
  ]);
  assertEquals([bad.status, bad.skipped], ["fail", ["gate:g1"]]);
});

Deno.test("R5: an answer whose gate_closed event is lost is still a decision", () => {
  assertEquals(r5Review([answer(5)]).status, "unknown");
  assertEquals(
    r5Review([answer(5), issued("d", { kind: "DISPATCH", issued_at: at(6) })]).status,
    "fail",
  );
});

// ---- R10(b) hasRule ---------------------------------------------------------------------------

const judge = (id: string, min: number, key: string | undefined = KEY): IssuedEvent =>
  issued(id, {
    kind: "WORK",
    detail: "judge",
    refs: key ? [`key:${key}`] : [],
    issued_at: at(min),
  });

Deno.test("hasRule: the store as of the judgment's issue time, without its own RULE_REVIEW's rule", () => {
  const j = judge("j1", 10);
  const events: LogEvent[] = [
    j,
    issued("rj1", { kind: "RULE_REVIEW", detail: "judge:j1", issued_at: at(12) }),
  ];
  const has = judgmentHasRule(events, [rule({ created_at: at(5) })]);
  assertEquals(has(j), true);
  // written later: the scene had no rule when it was judged
  assertEquals(judgmentHasRule(events, [rule({ created_at: at(20) })])(j), false);
  // written by the judgment's own review, even before the time it is compared with
  assertEquals(judgmentHasRule(events, [rule({ created_by: "rj1", created_at: at(5) })])(j), false);
  // retired by its own review: it still counted when the judgment was issued
  const retired = rule({
    created_at: at(5),
    status: "superseded",
    superseded_by: "rj1",
    superseded_at: at(8),
  });
  assertEquals(judgmentHasRule(events, [retired])(j), true);
  // retired earlier by someone else
  const gone = rule({
    created_at: at(1),
    status: "superseded",
    superseded_by: "x",
    superseded_at: at(8),
  });
  assertEquals(judgmentHasRule(events, [gone])(j), false);
  // another key
  assertEquals(judgmentHasRule(events, [rule({ key: OTHER, created_at: at(5) })])(j), false);
  // unknown: unreadable store, or no key on the issued event
  assertEquals(judgmentHasRule(events, undefined)(j), undefined);
  assertEquals(judgmentHasRule(events, [])(judge("j2", 10, "")), undefined);
  assertEquals(
    judgeKey(issued("x", { kind: "WORK", detail: "judge", input: { key: OTHER } })),
    OTHER,
  );
});

Deno.test("rulesAsOf over a list agrees with RuleStore.rulesAsOf over the file", async () => {
  const dir = await tempDir();
  try {
    let t = 0;
    const store = new RuleStore(`${dir}/rules.json`, {
      now: () => new Date(Date.UTC(2030, 0, 1, 0, ++t)),
    });
    const base = {
      key_text: "kt",
      kind: "k",
      condition: "c",
      scope: "s",
      exceptions: "e",
      outcome: "o",
      source: "gate" as const,
    };
    const r1 = await store.addRule({ key: KEY, ...base }, "rr1"); // minute 1
    await store.addRule({ key: KEY, ...base, supersedes: r1.id }, "rr2"); // minute 2
    await store.addRule({ key: OTHER, ...base }, "rr3"); // minute 3
    const list = await store.list();
    for (const min of [0, 1, 2, 3, 4]) {
      for (const ex of [undefined, "rr1", "rr2", "rr3"]) {
        assertEquals(
          rulesAsOf(list, at(min), ex)?.map((r) => r.id),
          (await store.rulesAsOf(at(min), ex)).map((r) => r.id),
          `minute ${min} excluding ${ex}`,
        );
      }
    }
    assertEquals(rulesAsOf(list, "not a time"), undefined);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
