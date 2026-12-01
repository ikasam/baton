// fix34: R8's accepted-request denominator uses the same RECEIVE cross-check as R1/R2 (and R3).

import { assertEquals } from "./deps.ts";
import type { LogEvent } from "../src/log/actions.ts";
import type { RequestView } from "../src/request/store.ts";
import { computeReport, type ReportInput } from "../src/report/report.ts";

const at = (min: number) => new Date(Date.UTC(2030, 0, 1, 0, min)).toISOString();

const request = (id: string): RequestView =>
  ({
    id,
    title: id,
    valid: true,
    problems: [],
    createdBy: `RECEIVE:${id}`,
    beadsStatus: "open",
    acceptedAt: at(100),
    state: { st: "Accepted", crit: "c", due: at(600), rejections: 0, wh: 0, received: true },
  }) as RequestView;

const received = (id: string): LogEvent => ({
  type: "receive_class",
  action: id,
  session: "o1",
  turn: `turn-${id}`,
  token: "new_request",
  request: id,
  at: at(0),
});

const input = (events: LogEvent[], requests: RequestView[]): ReportInput => ({
  now: at(1000),
  events,
  audit: [],
  requests,
  telemetry: {
    observed: true,
    badLines: 0,
    droppedPoints: 0,
    sessions: new Map([["o1", {
      session: "o1",
      costUsd: 4,
      tokensTotal: 10,
      costObserved: true,
      tokensObserved: true,
    }]]),
  } as never,
  sessions: [{ id: "o1", telemetryId: "o1" }],
  ticksObserved: 0,
  supplied: {},
});

const row = (i: ReportInput, id: string) => computeReport(i).find((r) => r.id === id)!;

Deno.test("R8 is unknown when an accepted request has no RECEIVE event, with the discrepancy", () => {
  const ok = row(input([received("r1")], [request("r1")]), "R8");
  assertEquals(ok.value, 4);
  const missing = row(input([], [request("r1")]), "R8");
  assertEquals(missing.value, "unknown");
  assertEquals(
    (missing.evidence as { discrepancies: { requestWithoutReceive: string[] } }).discrepancies
      .requestWithoutReceive,
    ["r1"],
  );
});

Deno.test("R8 is unknown when a RECEIVE event has no request in the store", () => {
  const r = row(input([received("r1"), received("r2")], [request("r1")]), "R8");
  assertEquals(r.value, "unknown");
  assertEquals(
    (r.evidence as { discrepancies: { receiveWithoutRequest: string[] } }).discrepancies
      .receiveWithoutRequest,
    ["r2"],
  );
});

Deno.test("R3 does not pass while the store and the RECEIVE events disagree", () => {
  assertEquals(row(input([], [request("r1")]), "R3").value === "pass", false);
});
