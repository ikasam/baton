// Disposition of a user's L3 event (bt-rcq.34): a gate answer about building baton belongs to no
// request and no baton action follows it, so it was unmatched (R3) and pending (R15) for ever.
// `baton event-disposed` records what became of it. It never lowers a count.

import { assertEquals } from "./deps.ts";
import type { LogEvent } from "../src/log/actions.ts";
import type { RequestView } from "../src/request/store.ts";
import { auditCommand } from "../src/audit/audit.ts";
import { type CliContext, run } from "../src/cli/main.ts";
import { l3Dispositions } from "../src/report/l3_disposition.ts";
import { computeReport, type ReportInput } from "../src/report/report.ts";
import { tempDir } from "./scratch_db.ts";

const at = (min: number) => new Date(Date.UTC(2030, 0, 1, 0, min)).toISOString();

const execAt = (command: string, ok = true, min = 50): LogEvent => ({
  type: "exec",
  id: null,
  session: "o1",
  command,
  ok,
  at: at(min),
});
const disposed = (event: string, request: string, min = 50): LogEvent =>
  execAt(`l3_event_disposed ${event} ${request}`, true, min);

const input = (over: Partial<ReportInput> = {}): ReportInput => ({
  now: at(1000),
  events: [],
  audit: [],
  requests: [],
  telemetry: undefined,
  sessions: [{ id: "o1", telemetryId: "o1" }],
  ticksObserved: 0,
  supplied: {},
  l3Events: [
    { id: "journal-1", at: at(5), kind: "close", task: "bt-gate" },
    { id: "journal-2", at: at(6), kind: "close", task: "bt-gate2" },
  ],
  ...over,
});

const row = (i: ReportInput, id: string) => computeReport(i).find((r) => r.id === id)!;

const req = (id: string) =>
  ({
    id,
    title: id,
    valid: true,
    problems: [],
    createdBy: `RECEIVE:${id}`,
    beadsStatus: "open",
    state: { st: "Working", crit: "c", due: at(600), rejections: 0, wh: 0, received: true },
  }) as unknown as RequestView;

Deno.test("disposition: without one, a gate answer is unmatched for R3 and pending for R15", () => {
  const r3 = row(input(), "R3").evidence as { unmatchedIds: string[] };
  assertEquals(r3.unmatchedIds.sort(), ["journal-1", "journal-2"]);
  assertEquals((row(input(), "R15").evidence as { pending: number }).pending, 2);
});

Deno.test("disposition `none`: R15 stops waiting and lists it; R3 still counts it as unmatched", () => {
  const i = input({ events: [disposed("journal-1", "none")] });
  const r15 = row(i, "R15").evidence as {
    pending: number;
    disposedEvents: { id: string; request: string }[];
  };
  assertEquals(r15.pending, 1);
  assertEquals(r15.disposedEvents, [{ id: "journal-1", request: "none" }]);
  const r3 = row(i, "R3").evidence as { total: number; unmatchedIds: string[] };
  assertEquals(r3.total, 2); // never lowers a count
  assertEquals(r3.unmatchedIds.sort(), ["journal-1", "journal-2"]);
});

Deno.test("disposition does not hide a miss: an action issued for the task without the ref stays unreferenced", () => {
  const issuedFor = {
    type: "issued",
    id: "a-1",
    role: "orchestrator",
    session: "o1",
    task: "bt-gate",
    kind: "WORK",
    commands: [],
    accepts: [],
    input: {},
    issued_at: at(10),
  } as unknown as LogEvent;
  const i = input({ events: [issuedFor, disposed("journal-1", "none")] });
  const r15 = row(i, "R15");
  const ev = r15.evidence as { unreferenced: string[]; disposedEvents: unknown[] };
  assertEquals(ev.unreferenced, ["journal-1"]);
  assertEquals(ev.disposedEvents, []);
  assertEquals(r15.value, "fail");
});

Deno.test("disposition: an action issued after it, without the ref, is not charged to the event", () => {
  const later = {
    type: "issued",
    id: "a-2",
    role: "orchestrator",
    session: "o1",
    task: "bt-gate",
    kind: "WORK",
    commands: [],
    accepts: [],
    input: {},
    issued_at: at(60),
  } as unknown as LogEvent;
  const i = input({ events: [disposed("journal-1", "none", 50), later] });
  const ev = row(i, "R15").evidence as {
    unreferenced: string[];
    disposedEvents: { id: string }[];
  };
  assertEquals(ev.unreferenced, []);
  assertEquals(ev.disposedEvents.map((d) => d.id), ["journal-1"]);
});

Deno.test("disposition with a request: R3 charges the event to that request", () => {
  const i = input({ events: [disposed("journal-1", "r1")], requests: [req("r1")] });
  const r3 = row(i, "R3").evidence as {
    unmatchedIds: string[];
    perRequest: Record<string, number>;
  };
  assertEquals(r3.perRequest.r1, 1);
  assertEquals(r3.unmatchedIds, ["journal-2"]);
});

Deno.test("disposition naming a request the store does not know does not attribute it", () => {
  const i = input({ events: [disposed("journal-1", "ghost")], requests: [req("r1")] });
  const r3 = row(i, "R3").evidence as { unmatchedIds: string[] };
  assertEquals(r3.unmatchedIds.sort(), ["journal-1", "journal-2"]);
});

Deno.test("disposition: the first record of an event wins; malformed ones are ignored", () => {
  const m = l3Dispositions([
    disposed("journal-1", "none", 1),
    disposed("journal-1", "r1", 2),
    execAt("l3_event_disposed journal-2"),
    execAt("l3_event_disposed journal-3 r1", false),
  ]);
  assertEquals([...m.keys()], ["journal-1"]);
  assertEquals(m.get("journal-1")?.request, null);
});

Deno.test("baton event-disposed is an on-table command (not R10 off-table)", () => {
  const tu = (command: string) => ({ at: at(5), tool: "Bash", command });
  const ok = auditCommand(tu("baton event-disposed journal-1 none --session o1"), []);
  assertEquals([ok.offTable.length, ok.matched], [0, 1]);
  assertEquals(auditCommand(tu("baton event-disposed journal-1 none > f"), []).offTable.length, 1);
});

Deno.test("baton event-disposed: records once, refuses a bad id and a second record", async () => {
  const dir = await tempDir();
  try {
    const out: string[] = [];
    const err: string[] = [];
    const ctx: CliContext = {
      out: (l) => out.push(l),
      err: (l) => err.push(l),
      env: () => undefined,
      clock: () => new Date(Date.UTC(2030, 0, 1)),
      newId: () => "a-new",
      makeStore: () => {
        throw new Error("no store");
      },
    };
    const cli = (...a: string[]) => run([...a, "--state-dir", dir], ctx);
    assertEquals(
      await cli("event-disposed", "journal-9", "none", "--session", "o1"),
      0,
      err.join(),
    );
    assertEquals(out.at(-1), "recorded: journal-9 disposed (none)");
    assertEquals(await cli("event-disposed", "journal-9", "r1", "--session", "o1"), 1);
    assertEquals(await cli("event-disposed", "gate-9", "none", "--session", "o1"), 1);
    assertEquals(await cli("event-disposed", "journal-8", "a b", "--session", "o1"), 1);
    assertEquals(await cli("event-disposed", "journal-8", "none"), 2);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
