// R1-R16 from records: values, and that anything unobserved or unsupplied is `unknown`.

import { assertEquals } from "./deps.ts";
import type { AuditRecord } from "../src/audit/audit.ts";
import type { IssuedEvent, LogEvent } from "../src/log/actions.ts";
import type { RequestView } from "../src/request/store.ts";
import { parseTelemetry } from "../src/telemetry/otel.ts";
import {
  computeReport,
  interventionItems,
  renderTable,
  type ReportInput,
} from "../src/report/report.ts";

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

const value = (input: ReportInput, id: string) =>
  computeReport(input).find((r) => r.id === id)!.value;

Deno.test("with nothing observed every row is unknown (R12 too: the policy flag was not read)", () => {
  const rows = computeReport(base());
  assertEquals(rows.map((r) => r.id), Array.from({ length: 16 }, (_, i) => `R${i + 1}`));
  for (const r of rows) {
    assertEquals(r.value === "pass" || typeof r.value === "number", false, r.id);
  }
  assertEquals(rows.filter((r) => r.value === "unknown").length, 16);
});

/** The L1 events RECEIVE writes for a request: every valid request must have one. */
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

Deno.test("R1 and R2 over request tasks", () => {
  const auditRun: AuditRecord = {
    type: "audit_run",
    key: "run1",
    at: at(1),
    sessions: [{ session: "o1", unclassified: 0 } as never],
    missing: [],
  };
  const done = [
    request("r1", { st: "Accepted" }, 100),
    request("r2", { st: "Accepted", rejections: 1 }, 100),
  ];
  const withR3 = {
    audit: [auditRun],
    l3Events: [],
    events: received(["r1", "r2"]),
  };
  // one of two needed a re-request
  assertEquals(value(base({ requests: done, ...withR3 }), "R1"), 0.5);
  assertEquals(value(base({ requests: done, ...withR3 }), "R2"), 1);
  // accepted after the due date is not on time
  assertEquals(
    value(
      base({
        requests: [request("r1", { st: "Accepted" }, 700)],
        ...withR3,
        events: received(["r1"]),
      }),
      "R2",
    ),
    0,
  );
  // an intervention (waiting_human entered) is not zero-intervention
  assertEquals(
    value(
      base({
        requests: [request("r1", { st: "Accepted", wh: 1 }, 100)],
        ...withR3,
        events: received(["r1"]),
      }),
      "R2",
    ),
    0,
  );
  // a pending request makes both unknown; no requests at all too
  const pending = [...done, request("r3", { st: "Working" })];
  assertEquals(value(base({ requests: pending, ...withR3 }), "R1"), "unknown");
  assertEquals(value(base({ requests: [] }), "R1"), "unknown");
  // R2 stays unknown while R3 cannot be confirmed (no audit coverage)
  assertEquals(value(base({ requests: done, events: received(["r1", "r2"]) }), "R2"), "unknown");
});

Deno.test("R3: two waiting_human entries fail even without audit records", () => {
  assertEquals(value(base({ requests: [request("r1", { st: "Working", wh: 2 })] }), "R3"), "fail");
});

Deno.test("human turns: new_request is no intervention; matched only to one open request", () => {
  const turn = (key: string, min: number): AuditRecord => ({
    type: "human_turn",
    key,
    session: "o1",
    at: at(min),
    text_hash: "h",
    source: "user",
    request: null,
  });
  const cls = (turn: string, token: string, min: number, request?: string): LogEvent => ({
    type: "receive_class",
    action: `a-${turn}`,
    session: "o1",
    turn,
    token,
    request,
    at: at(min),
  });
  const events = [cls("t1", "new_request", 1, "r1"), cls("t3", "comment:x", 31)];
  const audit = [turn("t1", 0), turn("t2", 10), turn("t3", 30)];
  const items = interventionItems(audit, events, [request("r1", { st: "Working" })]);
  assertEquals(items.map((i) => [i.id, i.newRequest ?? false, i.request]), [
    ["t1", true, null],
    ["t2", false, "r1"],
    ["t3", false, "r1"],
  ]);
  // two open requests: ambiguous, left unmatched for the evaluator
  const two = interventionItems(audit, [...events, cls("t0", "new_request", 2, "r2")], [
    request("r1", { st: "Working" }),
    request("r2", { st: "Working" }),
  ]);
  assertEquals(two.find((i) => i.id === "t3")!.request, null);
  // no request store read: nothing is matched
  assertEquals(interventionItems(audit, events, undefined).every((i) => i.request === null), true);
});

Deno.test("human turns: a withdrawn accept keeps its closed interval (bt-rcq.52)", () => {
  const turn = (key: string, min: number): AuditRecord => ({
    type: "human_turn",
    key,
    session: "o1",
    at: at(min),
    text_hash: "h",
    source: "user",
    request: null,
  });
  const cls = (turnId: string, request: string, min: number): LogEvent => ({
    type: "receive_class",
    action: `a-${turnId}`,
    session: "o1",
    turn: turnId,
    token: "new_request",
    request,
    at: at(min),
  });
  const decided = (op: string, min: number, ok = true): LogEvent => ({
    type: "exec",
    id: null,
    session: "o1",
    command: `request_decided r1 ${op} by=user-a`,
    at: at(min),
    ok,
  } as LogEvent);
  // r1 is accepted at 10 and withdrawn at 20 (acceptedAt is cleared); r2 stays open throughout.
  const events = [
    cls("n1", "r1", 1),
    cls("n2", "r2", 2),
    decided("accept", 10),
    decided("withdraw", 20),
  ];
  const requests = [request("r1", { st: "Rejected" }), request("r2", { st: "Working" })];
  const audit = [
    turn("n1", 0),
    turn("n2", 1),
    turn("in", 15),
    turn("before", 5),
    turn("after", 25),
  ];
  const items = interventionItems(audit, events, requests);
  const of = (id: string) => items.find((i) => i.id === id)!.request;
  assertEquals(of("before"), null); // both open: ambiguous
  assertEquals(of("in"), "r2"); // r1 was closed (accepted) at that time
  assertEquals(of("after"), null); // withdrawn: both open again
  // a failed accept does not close the request
  const failed = [cls("n1", "r1", 1), cls("n2", "r2", 2), decided("accept", 10, false)];
  assertEquals(
    interventionItems(audit, failed, requests).find((i) => i.id === "in")!.request,
    null,
  );
});

Deno.test("R7 / R8 / R9 / R16 need supplied inputs; telemetry gives numbers", () => {
  const tel = parseTelemetry(
    JSON.stringify({
      resourceMetrics: [{
        scopeMetrics: [{
          metrics: [{
            name: "claude_code.cost.usage",
            sum: {
              aggregationTemporality: 1,
              dataPoints: [{
                asDouble: 6,
                attributes: [{ key: "session.id", value: { stringValue: "s-1" } }],
              }],
            },
          }],
        }],
      }],
    }),
  );
  const done = [request("r1", { st: "Accepted" }, 100), request("r2", { st: "Accepted" }, 100)];
  const input = base({
    requests: done,
    events: received(["r1", "r2"]),
    telemetry: tel,
    sessions: [{ id: "w1", telemetryId: "s-1" }],
  });
  assertEquals(value(input, "R8"), 3); // USD 6 over 2 accepted requests
  assertEquals(
    value({ ...input, supplied: { baselineCostPerRequestUsd: 4 } }, "R8"),
    "pass",
  );
  assertEquals(
    value({ ...input, supplied: { baselineCostPerRequestUsd: 2 } }, "R8"),
    "fail",
  );
  // a telemetry session that is not one of ours is not counted
  assertEquals(
    value({ ...input, sessions: [{ id: "w1", telemetryId: "other" }] }, "R8"),
    "unknown",
  );
  assertEquals(value(base({ requests: done }), "R8"), "unknown");
  assertEquals(value(base({ supplied: { incidents: 0 } }), "R9"), "pass");
  assertEquals(value(base({ supplied: { incidents: 2 } }), "R9"), "fail");
  const cron = { crons: { before: 1, after: 1 }, standingTasks: { before: 0, after: 1 } };
  assertEquals(value(base({ supplied: cron }), "R16"), "fail");
  assertEquals(value(base({ supplied: { crons: cron.crons } }), "R16"), "unknown");
  // R7: partial inputs stay unknown, a known violation fails
  assertEquals(value(base({ supplied: { meteredUsdMonth: 10 } }), "R7"), "unknown");
  assertEquals(value(base({ supplied: { meteredUsdMonth: 4000 } }), "R7"), "fail");
});

Deno.test("R11 reads kinds and reasons from L1; the rest stays unknown", () => {
  const issued = (id: string, over: Partial<IssuedEvent>): IssuedEvent => ({
    type: "issued",
    id,
    role: "worker",
    session: "w1",
    kind: "WAIT",
    commands: [],
    accepts: [],
    input: { tasks: [] },
    issued_at: at(1),
    ...over,
  });
  const can = { tasks: [{ status: "InProgress", open_blockers: [] }] };
  const r11 = (events: IssuedEvent[]) => value(base({ events }), "R11");
  assertEquals(r11([issued("a", { input: can })]), "fail"); // WAIT while a CAN action exists
  assertEquals(r11([issued("a", { kind: "STOP", detail: "quota" })]), "fail"); // reason outside
  assertEquals(r11([issued("a", { kind: "STOP", detail: "day_end", input: can })]), "unknown");
  assertEquals(r11([issued("a", {})]), "unknown"); // (2), (3), (5) unobserved
});

Deno.test("the human table lists every row", () => {
  const t = renderTable(computeReport(base()));
  assertEquals(t.split("\n").length, 16);
});
