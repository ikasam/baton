// `report --manual-session` (bt-rcq.37, gate bt-9cm A): R10 (a) counts only baton's automation. The
// off-table and unclassified commands of a session named as driven by hand are not counted and are
// listed by name; the audit still reads that session (coverage) and nothing else changes.

import { assert, assertEquals } from "./deps.ts";
import type { AuditRecord } from "../src/audit/audit.ts";
import { computeReport, type ReportInput } from "../src/report/report.ts";

const at = (min: number) => new Date(Date.UTC(2030, 0, 1, 0, min)).toISOString();

const off = (key: string, session: string, min: number): AuditRecord => ({
  type: "offtable",
  key,
  session,
  at: at(min),
  category: "bd",
  program: "bd",
  command: "h",
} as unknown as AuditRecord);
const unc = (key: string, session: string, min: number, count: number): AuditRecord => ({
  type: "unclassified",
  key,
  session,
  at: at(min),
  count,
} as unknown as AuditRecord);
const run = (min: number, unclassified: Record<string, number> = {}): AuditRecord => ({
  type: "audit_run",
  key: `run:${min}`,
  at: at(min),
  sessions: ["orch", "w1"].map((session) => ({
    session,
    path_hash: "p",
    unclassified: unclassified[session] ?? 0,
    malformed: 0,
  })),
  missing: [],
} as unknown as AuditRecord);

const input = (over: Partial<ReportInput> = {}): ReportInput => ({
  now: at(5000),
  events: [],
  audit: [],
  requests: [],
  telemetry: undefined,
  sessions: [{ id: "orch", telemetryId: "orch" }, { id: "w1", telemetryId: "w1" }],
  ticksObserved: 3,
  supplied: {},
  ...over,
});
const r10 = (i: ReportInput) => computeReport(i).find((r) => r.id === "R10")!;
// Part (a) of R10 only (commands). Part (b) needs issued actions, which these fixtures do not have,
// so the row value as a whole stays unknown; the reasons say what part (a) found.
const aOk = (row: { evidence: Record<string, unknown> }) =>
  (row.evidence.reasons as string[]).every((r) =>
    !r.includes("off-table") && !r.includes("unclassified")
  );
type Ev = {
  offTable: number;
  unclassified: number;
  auditedSessions: number;
  outsideAutomation?: { sessions: string[]; offTable: number; unclassified: number };
};

Deno.test("R10 manual session: its off-table commands are not counted and are listed by name", () => {
  const audit = [off("k1", "orch", 10), off("k2", "orch", 20), run(30)];
  assertEquals(r10(input({ audit })).value, "fail"); // no flag: unchanged
  const row = r10(input({ audit, manualSessions: ["orch"] }));
  assertEquals(aOk(row), true);
  const ev = row.evidence as Ev;
  assertEquals(ev.offTable, 0);
  assertEquals(ev.outsideAutomation, { sessions: ["orch"], offTable: 2, unclassified: 0 });
});

Deno.test("R10 manual session: another session's off-table command still counts", () => {
  const audit = [off("k1", "orch", 10), off("k2", "w1", 20), run(30)];
  const row = r10(input({ audit, manualSessions: ["orch"] }));
  assertEquals(row.value, "fail");
  const ev = row.evidence as Ev;
  assertEquals(ev.offTable, 1);
  assertEquals(ev.outsideAutomation?.offTable, 1);
});

Deno.test("R10 manual session: its unclassified commands do not make R10 unknown, another's do", () => {
  const audit = [unc("u1", "orch", 10, 3), run(30, { orch: 3 })];
  assertEquals(aOk(r10(input({ audit }))), false);
  const row = r10(input({ audit, manualSessions: ["orch"] }));
  assertEquals(aOk(row), true);
  assertEquals((row.evidence as Ev).unclassified, 0);
  assertEquals((row.evidence as Ev).outsideAutomation?.unclassified, 3);
  const other = [unc("u2", "w1", 10, 1), run(30, { w1: 1 })];
  assertEquals(aOk(r10(input({ audit: other, manualSessions: ["orch"] }))), false);
});

Deno.test("R10 manual session: the audit still reads the session (coverage is unchanged)", () => {
  const audit = [off("k1", "orch", 10), run(30)];
  const ev = r10(input({ audit, manualSessions: ["orch"] })).evidence as Ev;
  assertEquals(ev.auditedSessions, 2);
  // a session the last audit did not read still makes it unknown, named or not
  const missing = {
    type: "audit_run",
    key: "run:m",
    at: at(40),
    sessions: [{ session: "w1", path_hash: "p", unclassified: 0, malformed: 0 }],
    missing: ["orch"],
  } as unknown as AuditRecord;
  assertEquals(
    r10(input({ audit: [off("k1", "orch", 10), missing], manualSessions: ["orch"] })).value,
    "unknown",
  );
});

Deno.test("R10 manual session with --since: only the records inside the window are listed", () => {
  const audit = [off("k1", "orch", 10), off("k2", "orch", 600), run(700)];
  const row = r10(input({ audit, since: at(500), manualSessions: ["orch"] }));
  const ev = row.evidence as Ev & { outsideObservation: { offTable: number } };
  assertEquals(aOk(row), true);
  assertEquals(ev.outsideAutomation?.offTable, 1);
  assert(ev.outsideObservation.offTable === 0); // the manual one before `since` is not double counted
});
