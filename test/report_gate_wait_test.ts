// `report --gate-wait` (gate bt-2nf): a stall while the orchestrator waits for a human gate is not
// counted in R6 and is listed by gate id; a usage-hold wait is never named and stays counted.

import { assert, assertEquals } from "./deps.ts";
import type { LogEvent } from "../src/log/actions.ts";
import { type CliContext, run } from "../src/cli/main.ts";
import { computeReport, type ReportInput } from "../src/report/report.ts";
import { type GateWait, r6StallToProgress } from "../src/report/metrics.ts";
import { tempDir } from "./scratch_db.ts";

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
const r6 = (i: ReportInput) => computeReport(i).find((r) => r.id === "R6")!;
type Ev = {
  excludedHumanGateWaits?: {
    waits: { gate: string; start: string; end: string; excludedMs: number }[];
    totalExcludedMs: number;
  };
  maxMs?: number;
};

Deno.test("a closed stall that waited on a human gate is excluded, by name", () => {
  // 10 h stall; the gate was open for 9 h 50 min of it.
  const events = [open(0), close(0, 600)];
  assertEquals(r6(input({ events })).value, "fail");
  const w: GateWait[] = [{ gate: "bt-x", start: at(5), end: at(595) }];
  const row = r6(input({ events, gateWaits: w }));
  assertEquals(row.value, "pass");
  const ev = row.evidence as Ev;
  assertEquals(ev.maxMs, 10 * 60_000);
  assertEquals(ev.excludedHumanGateWaits, {
    waits: [{ gate: "bt-x", start: at(5), end: at(595), excludedMs: 590 * 60_000 }],
    totalExcludedMs: 590 * 60_000,
  });
});

Deno.test("a usage-hold wait is never named, so the stall is counted in full", () => {
  const events = [open(0), close(0, 600)];
  // The only named wait lies outside the stall: nothing is taken out, the stall still fails.
  const w: GateWait[] = [{ gate: "bt-other", start: at(900), end: at(950) }];
  const row = r6(input({ events, gateWaits: w }));
  assertEquals(row.value, "fail");
  assertEquals((row.evidence as Ev).excludedHumanGateWaits?.totalExcludedMs, 0);
  // And with no flag the evidence has no exclusion key at all.
  assertEquals("excludedHumanGateWaits" in r6(input({ events })).evidence, false);
});

Deno.test("only the named human-gate part is taken out: the remainder is still charged", () => {
  // 3 h stall; 1 h of it waited on a gate, 2 h did not (e.g. a usage hold): still above 60 min.
  const events = [open(0), close(0, 180)];
  const row = r6(input({ events, gateWaits: [{ gate: "bt-x", start: at(0), end: at(60) }] }));
  assertEquals(row.value, "fail");
  assertEquals((row.evidence as Ev).maxMs, 120 * 60_000);
});

Deno.test("an open stall waiting on a still-open gate (no end) runs to now", () => {
  // now = minute 5000; stall since minute 0; the gate opened at minute 10 and is still open.
  const events = [open(0)];
  const failing = r6(input({ events }));
  assertEquals(failing.value, "fail");
  const row = r6(input({ events, now: at(120), gateWaits: [{ gate: "bt-x", start: at(10) }] }));
  assertEquals(row.value, "unknown"); // 10 min charged, not yet resolved
  const o = (row.evidence as { open: number }).open;
  assertEquals(o, 1);
});

Deno.test("overlapping named waits are taken out once", () => {
  const events = [open(0), close(0, 100)];
  const res = r6StallToProgress(events, {
    now: at(5000),
    ticksObserved: 1,
    gateWaits: [
      { gate: "bt-a", start: at(10), end: at(60) },
      { gate: "bt-b", start: at(40), end: at(90) },
    ],
  });
  assertEquals(res.maxMs, 20 * 60_000); // 100 - (10..90) = 20 min
  assertEquals(res.excludedHumanGateWaits?.totalExcludedMs, 80 * 60_000);
  assertEquals(res.excludedHumanGateWaits?.waits.map((x) => x.excludedMs), [
    50 * 60_000,
    50 * 60_000,
  ]);
});

Deno.test("the CLI rejects a malformed --gate-wait", async () => {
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
    for (const bad of ["bt-x", "bt-x,notatime", `bt-x,${at(5)},${at(1)}`, `bt-x,${at(1)},z,y`]) {
      errs.length = 0;
      assertEquals(await run(["report", "--state-dir", dir, "--gate-wait", bad], ctx), 2, bad);
      assert(errs.join("\n").includes("--gate-wait"), errs.join("\n"));
    }
    // Well-formed: with and without an end.
    assertEquals(
      await run(["report", "--state-dir", dir, "--gate-wait", `bt-x,${at(1)},${at(5)}`], ctx),
      0,
    );
    assertEquals(await run(["report", "--state-dir", dir, "--gate-wait", `bt-x,${at(1)}`], ctx), 0);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("R6 evidence lists every stall with its interval and the gate waits that overlap it", () => {
  // stall 1: 0..300 min, a gate wait covers 60..120 and another 100..150 (union 90 min);
  // stall 2: 400..410 min, no wait; stall 3 is still open: 4990..5000 (now), no wait.
  const events = [open(0), close(0, 300), open(400), close(400, 410), open(4990)];
  const w: GateWait[] = [
    { gate: "bt-a", start: at(60), end: at(120) },
    { gate: "bt-b", start: at(100), end: at(150) },
  ];
  const ev = r6(input({ events, gateWaits: w })).evidence as {
    stalls: {
      session: string;
      since: string;
      end: string;
      open: boolean;
      grossMs: number;
      excludedMs: number;
      netMs: number;
      gates: { gate: string; overlapMs: number }[];
    }[];
    maxMs?: number;
  };
  // longest net first
  assertEquals(ev.stalls.map((s) => [s.since, s.open, s.netMs / 60_000]), [
    [at(0), false, 210],
    [at(400), false, 10],
    [at(4990), true, 10],
  ]);
  const first = ev.stalls[0];
  assertEquals(
    [first.end, first.grossMs, first.excludedMs, first.netMs],
    [at(300), 300 * 60_000, 90 * 60_000, 210 * 60_000],
  );
  assertEquals(first.gates, [
    { gate: "bt-a", overlapMs: 60 * 60_000 },
    { gate: "bt-b", overlapMs: 50 * 60_000 },
  ]);
  // the open stall runs to now and names no gate
  const o = ev.stalls.find((s) => s.open)!;
  assertEquals([o.end, o.gates], [at(5000), []]);
  // the longest net equals the evidence's max (open ones aside)
  assertEquals(ev.maxMs, 210 * 60_000);
});

Deno.test("R6 evidence lists stalls without any gate wait given", () => {
  const ev = r6(input({ events: [open(0), close(0, 30)] })).evidence as {
    stalls: { grossMs: number; excludedMs: number; netMs: number; gates: unknown[] }[];
  };
  assertEquals(ev.stalls.map((s) => [s.grossMs, s.excludedMs, s.netMs, s.gates.length]), [
    [30 * 60_000, 0, 30 * 60_000, 0],
  ]);
});
