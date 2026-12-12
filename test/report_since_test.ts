// Observation window of the report (bt-rcq.25): inputs before `--since` are outside the
// observation (no backfill): not charged to R3, not pending for R15, and listed in the evidence.

import { assert, assertEquals } from "./deps.ts";
import type { AuditRecord } from "../src/audit/audit.ts";
import type { LogEvent } from "../src/log/actions.ts";
import type { RequestView } from "../src/request/store.ts";
import { type CliContext, run } from "../src/cli/main.ts";
import { computeReport, type ReportInput } from "../src/report/report.ts";
import { tempDir } from "./scratch_db.ts";

const at = (min: number) => new Date(Date.UTC(2030, 0, 1, 0, min)).toISOString();

const turn = (key: string, min: number): AuditRecord => ({
  type: "human_turn",
  key,
  session: "o1",
  at: at(min),
  text_hash: "h",
  source: "user",
  request: null,
});

const input = (over: Partial<ReportInput> = {}): ReportInput => ({
  now: at(1000),
  events: [],
  audit: [turn("t-before", 10), turn("t-at", 20), turn("t-after", 30)],
  requests: [],
  telemetry: undefined,
  sessions: [{ id: "o1", telemetryId: "o1" }],
  ticksObserved: 0,
  supplied: {},
  l3Events: [
    { id: "j-before", at: at(5), kind: "close", task: "t-1" },
    { id: "j-after", at: at(40), kind: "close", task: "t-1" },
  ],
  ...over,
});

const row = (i: ReportInput, id: string) => computeReport(i).find((r) => r.id === id)!;

Deno.test("report window: without --since every input is charged, as before", () => {
  const r3 = row(input(), "R3");
  assertEquals((r3.evidence as { total: number }).total, 5);
  assertEquals("outsideObservation" in r3.evidence, false);
});

Deno.test("report window: inputs strictly before `since` are excluded and listed, the boundary counts", () => {
  const i = input({ since: at(20) });
  const r3 = row(i, "R3");
  const ev = r3.evidence as {
    total: number;
    unmatchedIds: string[];
    outsideObservation: { since: string; humanTurns: string[]; l3Events: string[] };
  };
  assertEquals(ev.total, 3); // t-at, t-after, j-after
  assertEquals(ev.unmatchedIds.sort(), ["j-after", "t-after", "t-at"]);
  assertEquals(ev.outsideObservation, {
    since: at(20),
    humanTurns: ["t-before"],
    l3Events: ["j-before"],
  });
  const r15 = row(i, "R15").evidence as {
    pending: number;
    outsideObservation: { humanTurns: string[] };
  };
  assertEquals(r15.pending, 3); // the excluded ones are not pending
  assertEquals(r15.outsideObservation.humanTurns, ["t-before"]);
});

Deno.test("report window: a window after every input leaves nothing to charge", () => {
  const ev = row(input({ since: at(500) }), "R3").evidence as {
    total: number;
    outsideObservation: { humanTurns: string[]; l3Events: string[] };
  };
  assertEquals(ev.total, 0);
  assertEquals(ev.outsideObservation.humanTurns.length + ev.outsideObservation.l3Events.length, 5);
});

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

Deno.test("report window: an input before `since` is outside even when it matches a request that started earlier (bt-2f6 A)", () => {
  const events: LogEvent[] = [
    {
      type: "receive_class",
      action: "a-r1",
      session: "o1",
      turn: "t-start",
      token: "new_request",
      request: "r1",
      at: at(1),
    },
  ];
  const i = input({
    events,
    requests: [req("r1")],
    audit: [turn("t-start", 0), turn("t-before", 10), turn("t-late", 30)],
    l3Events: [],
    since: at(20),
  });
  const ev = row(i, "R3").evidence as {
    perRequest: Record<string, number>;
    outsideObservation: { humanTurns: string[] };
  };
  // r1 started at 0 (before the window). The turn at 10 belongs to it but is before `since`: outside.
  // The turn at 30 is after `since`: it counts. The new_request turn is neither listed nor counted.
  assertEquals(ev.perRequest.r1, 1);
  assertEquals(ev.outsideObservation.humanTurns, ["t-before"]);
  // R2 names the window too
  assert("outsideObservation" in row(i, "R2").evidence);
  // one counted intervention is within the limit: no fail (the other inputs of this fixture keep it
  // from a pass)
  assertEquals(row(i, "R3").value === "fail", false);
});

Deno.test("report window: a request with interventions only before `since` has none in the window", () => {
  const events: LogEvent[] = [
    {
      type: "receive_class",
      action: "a-r1",
      session: "o1",
      turn: "t-start",
      token: "new_request",
      request: "r1",
      at: at(1),
    },
  ];
  const i = input({
    events,
    requests: [req("r1")],
    audit: [turn("t-start", 0), turn("t-b1", 10), turn("t-b2", 12), turn("t-b3", 14)],
    l3Events: [],
    since: at(20),
  });
  const ev = row(i, "R3").evidence as { perRequest: Record<string, number>; total: number };
  assertEquals(ev.perRequest.r1, undefined);
  assertEquals(ev.total, 0);
});

Deno.test("report window: an unresolved `other` turn before `since` is not pending for R15", () => {
  const events: LogEvent[] = [
    { type: "receive_other", action: "a-o", session: "o1", turn: "t-before", at: at(11) },
  ];
  const withWindow = row(input({ events, since: at(20) }), "R15").evidence as {
    receiveOtherUnresolved: number;
  };
  assertEquals(withWindow.receiveOtherUnresolved, 0);
  const without = row(input({ events }), "R15").evidence as { receiveOtherUnresolved: number };
  assertEquals(without.receiveOtherUnresolved, 1);
});

Deno.test("report window: an invalid `since` is refused, not silently ignored", () => {
  let thrown = false;
  try {
    computeReport(input({ since: "2030-01-01" }));
  } catch {
    thrown = true;
  }
  // Date.parse accepts a date-only string, so only a truly unparsable value throws
  assertEquals(thrown, false);
  let bad = false;
  try {
    computeReport(input({ since: "not a time" }));
  } catch {
    bad = true;
  }
  assertEquals(bad, true);
});

Deno.test("report --since: a date-time without a zone is a usage error", async () => {
  const dir = await tempDir();
  try {
    const errs: string[] = [];
    const ctx: CliContext = {
      out: () => {},
      err: (l) => errs.push(l),
      env: () => undefined,
      clock: () => new Date(Date.UTC(2030, 0, 1)),
      newId: () => "a-new",
      makeStore: () => {
        throw new Error("no store");
      },
    };
    assertEquals(
      await run(["report", "--state-dir", dir, "--since", "2030-01-01T00:00:00"], ctx),
      2,
    );
    assert(errs.join("\n").includes("--since"), errs.join("\n"));
    assertEquals(
      await run(["report", "--state-dir", dir, "--since", "2030-01-01T00:00:00Z"], ctx),
      0,
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
