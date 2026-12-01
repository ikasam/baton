// fix33: audit coverage is checked against the current session registry (L6).

import { assertEquals } from "./deps.ts";
import type { AuditRecord } from "../src/audit/audit.ts";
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

const received: LogEvent[] = [{
  type: "receive_class",
  action: "r1",
  session: "o1",
  turn: "turn-r1",
  token: "new_request",
  request: "r1",
  at: at(0),
}];

const run = (ids: string[]): AuditRecord => ({
  type: "audit_run",
  key: "a",
  at: at(1),
  sessions: ids.map((session) => ({ session, unclassified: 0, malformed: 0 }) as never),
  missing: [],
});

const input = (registry: string[], audited: string[]): ReportInput => ({
  now: at(1000),
  events: received,
  audit: [run(audited)],
  requests: [request("r1")],
  telemetry: undefined,
  sessions: registry.map((id) => ({ id, telemetryId: id })),
  ticksObserved: 0,
  supplied: { l3UserEventsObserved: true },
});

const value = (i: ReportInput, id: string) => computeReport(i).find((r) => r.id === id)!.value;

Deno.test("a session registered after the latest audit makes coverage incomplete", () => {
  const partial = input(["o1", "w1"], ["o1"]);
  for (const id of ["R2", "R3", "R15"]) assertEquals(value(partial, id), "unknown", id);
  // every registered session audited (summed across runs): coverage is complete again
  const full = input(["o1", "w1"], ["o1", "w1"]);
  assertEquals(value(full, "R3"), "pass");
  const split = { ...full, audit: [run(["o1"]), run(["w1"])] };
  assertEquals(value(split, "R3"), "pass");
});
