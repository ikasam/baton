// `report --since` also windows R6 and R10 (bt-rcq.35): a stall resolved, and an off-table command
// or judgment issued, before the observation start are outside it (no backfill).

import { assertEquals } from "./deps.ts";
import type { AuditRecord } from "../src/audit/audit.ts";
import type { LogEvent } from "../src/log/actions.ts";
import { computeReport, type ReportInput } from "../src/report/report.ts";

const at = (min: number) => new Date(Date.UTC(2030, 0, 1, 0, min)).toISOString();

const open = (min: number): LogEvent => ({
  type: "stall",
  session: "o1",
  phase: "open",
  since: at(min),
  at: at(min),
});
const close = (since: number, started: number): LogEvent => ({
  type: "stall",
  session: "o1",
  phase: "close",
  since: at(since),
  action: "a-1",
  started_at: at(started),
  resolved: "started",
  at: at(started),
});

const off = (key: string, min: number): AuditRecord => ({
  type: "offtable",
  key,
  session: "o1",
  at: at(min),
  category: "bd",
  program: "bd",
  command: "h",
} as unknown as AuditRecord);
const run = (min: number): AuditRecord => ({
  type: "audit_run",
  key: `run:${min}`,
  at: at(min),
  sessions: [{ session: "o1", path_hash: "p", unclassified: 0, malformed: 0 }],
  missing: [],
} as unknown as AuditRecord);

const input = (over: Partial<ReportInput> = {}): ReportInput => ({
  now: at(5000),
  events: [],
  audit: [],
  requests: [],
  telemetry: undefined,
  sessions: [{ id: "o1", telemetryId: "o1" }],
  ticksObserved: 3,
  supplied: {},
  ...over,
});
const row = (i: ReportInput, id: string) => computeReport(i).find((r) => r.id === id)!;

Deno.test("R6 window: a stall resolved before `since` is not measured and is counted outside", () => {
  const events = [open(0), close(0, 600), open(2000), close(2000, 2005)]; // 10 h, then 5 min
  const all = row(input({ events }), "R6");
  assertEquals(all.value, "fail");
  assertEquals("outsideObservation" in all.evidence, false);
  const w = row(input({ events, since: at(1000) }), "R6");
  assertEquals(w.value, "pass");
  const ev = w.evidence as { n: number; outsideObservation: { since: string; stalls: number } };
  assertEquals(ev.n, 1);
  assertEquals(ev.outsideObservation, { since: at(1000), stalls: 1 });
});

Deno.test("R6 window: a stall open at `since` and resolved after it stays charged", () => {
  const events = [open(900), close(900, 1500)]; // 10 h, straddles since
  const w = row(input({ events, since: at(1000) }), "R6");
  assertEquals(w.value, "fail");
  assertEquals((w.evidence as { n: number }).n, 1);
});

Deno.test("R10 window: an off-table command before `since` is outside; one after it counts", () => {
  const audit = [off("k1", 10), run(3000)];
  const events: LogEvent[] = [];
  assertEquals(row(input({ audit, events }), "R10").value, "fail");
  const w = row(input({ audit, events, since: at(1000) }), "R10");
  const ev = w.evidence as {
    offTable: number;
    outsideObservation: { since: string; offTable: number };
  };
  assertEquals(ev.offTable, 0);
  assertEquals(ev.outsideObservation.offTable, 1);
  const after = row(input({ audit: [...audit, off("k2", 1500)], events, since: at(1000) }), "R10");
  assertEquals((after.evidence as { offTable: number }).offTable, 1);
  assertEquals(after.value, "fail");
});

Deno.test("R10 window: the last audit run still gives the coverage", () => {
  const w = row(input({ audit: [off("k1", 10), run(500)], since: at(1000) }), "R10");
  const ev = w.evidence as { auditRan: boolean; auditedSessions: number };
  assertEquals([ev.auditRan, ev.auditedSessions], [true, 1]);
});

Deno.test("R10 window: an old command counted by a later run's summary does not make it unknown", () => {
  const oldUnclassified = {
    type: "unclassified",
    key: "u1",
    session: "o1",
    at: at(10),
    count: 1,
  } as unknown as AuditRecord;
  const lateRun = {
    type: "audit_run",
    key: "run:late",
    at: at(3000),
    sessions: [{ session: "o1", path_hash: "p", unclassified: 1, malformed: 0 }],
    missing: [],
  } as unknown as AuditRecord;
  const audit = [oldUnclassified, lateRun];
  assertEquals(row(input({ audit }), "R10").value, "unknown"); // no window: counted
  const w = row(input({ audit, since: at(1000) }), "R10");
  assertEquals((w.evidence as { unclassified: number }).unclassified, 0);
});
