// fix30: report rows that must be `unknown` instead of a vacuous pass, and the validation of
// the evaluator's --supplied input.

import { assertEquals } from "./deps.ts";
import type { AuditRecord } from "../src/audit/audit.ts";
import type { IssuedEvent, LogEvent } from "../src/log/actions.ts";
import type { RequestView } from "../src/request/store.ts";
import { parseTelemetry } from "../src/telemetry/otel.ts";
import { computeReport, type ReportInput, validateSupplied } from "../src/report/report.ts";

const at = (min: number) => new Date(Date.UTC(2030, 0, 1, 0, min)).toISOString();
const DUE = at(600);

const request = (id: string, over: Partial<RequestView["state"]> = {}, acceptedMin?: number) =>
  ({
    id,
    title: id,
    valid: true,
    problems: [],
    createdBy: `RECEIVE:${id}`,
    beadsStatus: "open",
    acceptedAt: acceptedMin === undefined ? undefined : at(acceptedMin),
    state: { st: "Received", crit: "c", due: DUE, rejections: 0, wh: 0, received: true, ...over },
  }) as RequestView;

const received = (ids: string[]): LogEvent[] =>
  ids.map((id) => ({
    type: "receive_class" as const,
    action: id,
    session: "o1",
    turn: `turn-${id}`,
    token: "new_request",
    request: id,
    at: at(0),
  }));

const base = (over: Partial<ReportInput> = {}): ReportInput => ({
  now: at(1000),
  events: [],
  audit: [],
  requests: undefined,
  telemetry: undefined,
  sessions: [{ id: "o1", telemetryId: "o1" }], // a known registry: audit coverage is judged on it
  ticksObserved: 0,
  supplied: {},
  ...over,
});

const row = (input: ReportInput, id: string) => computeReport(input).find((r) => r.id === id)!;
const value = (input: ReportInput, id: string) => row(input, id).value;

const covered: AuditRecord = {
  type: "audit_run",
  key: "run1",
  at: at(1),
  sessions: [{ session: "o1", unclassified: 0 } as never],
  missing: [],
};
const complete = { audit: [covered], supplied: { l3UserEventsObserved: true } };

Deno.test("R3: unknown when request tasks were never read or an invalid request exists", () => {
  assertEquals(value(base({ ...complete, requests: undefined }), "R3"), "unknown");
  const events = received(["r1"]);
  assertEquals(value(base({ ...complete, events, requests: [request("r1")] }), "R3"), "pass");
  const bad = { ...request("r2"), valid: false, problems: ["tampered"] } as RequestView;
  assertEquals(value(base({ ...complete, requests: [request("r1"), bad] }), "R3"), "unknown");
  // positive evidence still fails
  assertEquals(
    value(base({ ...complete, requests: [request("r1", { wh: 2 }), bad] }), "R3"),
    "fail",
  );
});

Deno.test("R3: a waiting_human entry adds to the turn count of the request", () => {
  const turn = (key: string, min: number): AuditRecord => ({
    type: "human_turn",
    key,
    session: "o1",
    at: at(min),
    text_hash: "h",
    source: "user",
    request: null,
  });
  const events = received(["r1"]);
  const one = base({ ...complete, events, requests: [request("r1", { wh: 1 })], audit: [covered] });
  assertEquals(value(one, "R3"), "pass"); // one wait alone is one intervention
  const both = base({
    ...complete,
    events,
    requests: [request("r1", { wh: 1 })],
    audit: [covered, turn("t1", 5)],
  });
  assertEquals(value(both, "R3"), "fail"); // one turn + one wait = 2
});

Deno.test("R1/R2: store and L1 RECEIVE new_request events must agree", () => {
  const done = [request("r1", { st: "Accepted" }, 100)];
  const ok = base({ ...complete, requests: done, events: received(["r1"]) });
  assertEquals(value(ok, "R1"), 1);
  assertEquals(value(ok, "R2"), 1);
  // a request without its RECEIVE event
  const noEvent = base({ ...complete, requests: done, events: [] });
  assertEquals(value(noEvent, "R1"), "unknown");
  assertEquals(value(noEvent, "R2"), "unknown");
  assertEquals(
    (row(noEvent, "R1").evidence.discrepancies as { requestWithoutReceive: string[] })
      .requestWithoutReceive,
    ["r1"],
  );
  // a RECEIVE new_request whose request task is gone (label removed or deleted with raw bd)
  const gone = base({ ...complete, requests: done, events: received(["r1", "r9"]) });
  assertEquals(value(gone, "R1"), "unknown");
  assertEquals(
    (row(gone, "R2").evidence.discrepancies as { receiveWithoutRequest: string[] })
      .receiveWithoutRequest,
    ["r9"],
  );
  // a forged created_by that names another action does not match the event
  const forged = [{ ...request("r1", { st: "Accepted" }, 100), createdBy: "RECEIVE:other" }];
  assertEquals(
    value(base({ ...complete, requests: forged as RequestView[], events: received(["r1"]) }), "R1"),
    "unknown",
  );
});

Deno.test("--supplied is validated: null, NaN, strings, negatives are unknown, never a pass", () => {
  const v = (supplied: unknown, id: string) => value(base({ supplied }), id);
  assertEquals(v({ weeklyShare: null, meteredUsdMonth: 10 }, "R7"), "unknown");
  assertEquals(v({ weeklyShare: "0.5", meteredUsdMonth: 10 }, "R7"), "unknown");
  assertEquals(v({ weeklyShare: 0.5, meteredUsdMonth: null }, "R7"), "unknown");
  assertEquals(v({ meteredUsdMonth: -1 }, "R7"), "unknown");
  assertEquals(v({ incidents: null }, "R9"), "unknown");
  assertEquals(v({ incidents: "0" }, "R9"), "unknown");
  assertEquals(v({ incidents: -1 }, "R9"), "unknown");
  assertEquals(v({ incidents: Number.NaN }, "R9"), "unknown");
  assertEquals(v({ incidents: Infinity }, "R9"), "unknown");
  assertEquals(v({ incidents: 0 }, "R9"), "pass");
  assertEquals(
    v({ crons: { before: 1, after: "0" }, standingTasks: { before: 0, after: 0 } }, "R16"),
    "unknown",
  );
  assertEquals(
    v({ crons: { before: 1, after: 0 }, standingTasks: { before: 0, after: 0 } }, "R16"),
    "pass",
  );
  // whole-file junk
  for (const junk of [null, [], "x", 5]) assertEquals(v(junk, "R9"), "unknown");
  assertEquals(
    value(
      base({ ...complete, supplied: { l3UserEventsObserved: "true" }, requests: [request("r1")] }),
      "R3",
    ),
    "unknown",
  );
  const r = validateSupplied({
    incidents: null,
    weeklyShare: 2,
    crons: 3,
    l3UserEventsObserved: 1,
  });
  assertEquals(r.invalid.sort(), ["crons", "incidents", "l3UserEventsObserved", "weeklyShare"]);
  assertEquals(row(base({ supplied: { incidents: null } }), "R9").evidence.suppliedInvalid, [
    "incidents",
  ]);
});

Deno.test("R14: unknown, not a vacuous pass, with no notify and no stall/tick evidence", () => {
  assertEquals(value(base({ ticksObserved: 0 }), "R14"), "unknown");
  assertEquals(value(base({ ticksObserved: 3 }), "R14"), "pass"); // ticks observed, nothing empty
});

Deno.test("R12: n/a only while policy.json says prohibited; otherwise unknown", () => {
  const p = (flag: unknown) =>
    value(base({ policy: { orchestrator_midday_rollover: flag } }), "R12");
  assertEquals(p("prohibited"), "n/a");
  assertEquals(p("allowed"), "unknown");
  assertEquals(p(undefined), "unknown");
  assertEquals(value(base(), "R12"), "unknown"); // file absent
  const roll = {
    type: "issued",
    id: "x",
    role: "orchestrator",
    session: "o1",
    kind: "ROLLOVER",
    commands: [],
    accepts: [],
    input: {},
    issued_at: at(1),
  } as IssuedEvent;
  assertEquals(
    value(base({ events: [roll], policy: { orchestrator_midday_rollover: "prohibited" } }), "R12"),
    "unknown",
  );
});

const tel = (points: [string | undefined, number][], extra = "") =>
  parseTelemetry(
    JSON.stringify({
      resourceMetrics: [{
        scopeMetrics: [{
          metrics: [{
            name: "claude_code.cost.usage",
            sum: {
              aggregationTemporality: 1,
              dataPoints: points.map(([s, v]) => ({
                asDouble: v,
                attributes: s ? [{ key: "session.id", value: { stringValue: s } }] : [],
              })),
            },
          }],
        }],
      }],
    }) + extra,
  );

Deno.test("R8: unknown when the telemetry sum is partial; dropped data is surfaced", () => {
  const done = [request("r1", { st: "Accepted" }, 100)];
  const mk = (t: ReturnType<typeof tel>, sessions: { id: string; telemetryId: string }[]) =>
    base({ requests: done, events: received(["r1"]), telemetry: t, sessions });
  const w1 = { id: "w1", telemetryId: "s-1" };
  const w2 = { id: "w2", telemetryId: "s-2" };
  assertEquals(value(mk(tel([["s-1", 4]]), [w1]), "R8"), 4);
  // w2 has no telemetry: the sum is partial
  const partial = row(mk(tel([["s-1", 4]]), [w1, w2]), "R8");
  assertEquals(partial.value, "unknown");
  assertEquals(
    (partial.evidence.telemetryHealth as { sessionsLackingTelemetry: string[] })
      .sessionsLackingTelemetry,
    ["w2"],
  );
  // a data point without a session id is dropped: counted, surfaced, R8 unknown
  const dropped = row(mk(tel([["s-1", 4], [undefined, 2]]), [w1]), "R8");
  assertEquals(dropped.value, "unknown");
  assertEquals((dropped.evidence.telemetryHealth as { droppedPoints: number }).droppedPoints, 1);
  // a torn line is counted and makes it unknown
  const torn = row(mk(tel([["s-1", 4]], '\n{"resourceMetrics":['), [w1]), "R8");
  assertEquals(torn.value, "unknown");
  assertEquals((torn.evidence.telemetryHealth as { badLines: number }).badLines, 1);
  // a session L1 issued actions to that is not in L6 has no telemetry either
  const issued = {
    type: "issued",
    id: "x",
    role: "worker",
    session: "ghost",
    kind: "WAIT",
    commands: [],
    accepts: [],
    input: {},
    issued_at: at(1),
  } as IssuedEvent;
  assertEquals(value({ ...mk(tel([["s-1", 4]]), [w1]), events: [issued] }, "R8"), "unknown");
});

Deno.test("R15: an unresolved `other` turn is never a pass", () => {
  const turn: AuditRecord = {
    type: "human_turn",
    key: "t1",
    session: "o1",
    at: at(0),
    text_hash: "h",
    source: "user",
    request: null,
  };
  const issued = {
    type: "issued",
    id: "a1",
    role: "orchestrator",
    session: "o1",
    kind: "RECEIVE",
    commands: [],
    accepts: [],
    input: {},
    refs: ["t1"],
    issued_at: at(1),
  } as IssuedEvent;
  const other: LogEvent = {
    type: "receive_other",
    action: "a1",
    session: "o1",
    turn: "t1",
    at: at(2),
  };
  const input = base({ audit: [covered, turn], supplied: { l3UserEventsObserved: true } });
  assertEquals(value({ ...input, events: [issued] }, "R15"), "pass");
  assertEquals(value({ ...input, events: [issued, other] }, "R15"), "unknown");
});
