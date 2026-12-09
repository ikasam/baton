// L5 gap of the pilot acceptance (bt-rcq.20): `next` and `tick` record the usage figures they saw
// (or `unknown` with the reason), and R7 shows what it rests on.

import { assertEquals } from "./deps.ts";
import { tempDir } from "./scratch_db.ts";
import { ActionLog, type LogEvent } from "../src/log/actions.ts";
import { computeReport, type ReportInput } from "../src/report/report.ts";

const at = (min: number) => new Date(Date.UTC(2030, 0, 1, 0, min)).toISOString();

const sample = (min: number, week: number | null, reason = "no usage.json"): LogEvent =>
  week === null ? { type: "usage", source: "tick", known: false, reason, at: at(min) } : {
    type: "usage",
    source: "next",
    known: true,
    week_share: week,
    five_hour_share: 0.1,
    observed_at: at(min),
    at: at(min),
  };

const base = (events: LogEvent[], supplied: ReportInput["supplied"] = {}): ReportInput => ({
  now: at(1000),
  events,
  audit: [],
  requests: [],
  telemetry: undefined,
  sessions: [],
  ticksObserved: 0,
  supplied,
});

const r7 = (i: ReportInput) => computeReport(i).find((r) => r.id === "R7")!;
// deno-lint-ignore no-explicit-any
const ev = (i: ReportInput): any => r7(i).evidence;

Deno.test("L5: the log writes a usage record with the figures, or unknown with the reason", async () => {
  const dir = await tempDir();
  try {
    const log = new ActionLog(`${dir}/actions.jsonl`, () => new Date(0));
    await log.usage("next", {
      known: true,
      weekShare: 0.4,
      fiveHourShare: 0.2,
      observedAt: at(0),
    });
    await log.usage("tick", { known: false, reason: "no usage.json" });
    const lines = (await Deno.readTextFile(`${dir}/actions.jsonl`)).trim().split("\n").map((l) =>
      JSON.parse(l)
    );
    assertEquals(lines.map((l) => [l.type, l.source, l.known, l.week_share, l.reason]), [
      ["usage", "next", true, 0.4, undefined],
      ["usage", "tick", false, undefined, "no usage.json"],
    ]);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("L5: R7 weekly share is the highest sampled figure, and its evidence says how many samples", () => {
  const i = base([sample(1, 0.3), sample(2, null), sample(3, 0.5)]);
  const e = ev(i);
  assertEquals(e.weeklyShare, 0.5);
  assertEquals(
    [e.l5.samples, e.l5.known, e.l5.unknown, e.l5.maxWeekShare, e.basis.weeklyShare],
    [3, 2, 1, 0.5, true],
  );
  assertEquals(e.l5.unknownReasons, { "no usage.json": 1 });
});

Deno.test("L5: a sample over 90% fails R7; the evaluator's supplied figure wins over samples", () => {
  assertEquals(ev(base([sample(1, 0.95)])).weeklyShare, 0.95);
  assertEquals(ev(base([sample(1, 0.95)], { weeklyShare: 0.2 })).weeklyShare, 0.2);
});

Deno.test("L5: a very long run of samples does not break the report (no argument spread)", () => {
  const many: LogEvent[] = [];
  for (let i = 0; i < 300_000; i++) many.push(sample(1 + (i % 1000), 0.3));
  many.push(sample(5, 0.6));
  assertEquals(ev(base(many)).weeklyShare, 0.6);
});

Deno.test("L5: only the last 7 days count; an old peak does not hold R7 at fail", () => {
  const i = base([sample(1, 0.95), sample(8 * 24 * 60 - 5, 0.2)]);
  i.now = at(8 * 24 * 60);
  assertEquals(ev(i).weeklyShare, 0.2);
  assertEquals(ev(i).l5.samples, 1);
});

Deno.test("L5: only unknown samples (or none) keep the weekly share unknown and say why", () => {
  const only = ev(base([sample(1, null, "usage reading is stale (20 min old)")]));
  assertEquals(String(only.weeklyShare).startsWith("unknown (every L5 sample"), true);
  assertEquals(only.l5.unknownReasons, { stale: 1 });
  assertEquals(only.basis.weeklyShare, false);
  const none = ev(base([]));
  assertEquals(none.weeklyShare, "unknown (no L5 usage sample was recorded)");
  assertEquals(none.l5.samples, 0);
});
