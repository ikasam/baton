// fix31: a report figure derived from data that was not observed is `unknown`.

import { assertEquals } from "./deps.ts";
import type { AuditRecord } from "../src/audit/audit.ts";
import type { LogEvent } from "../src/log/actions.ts";
import type { RequestView } from "../src/request/store.ts";
import { parseTelemetry } from "../src/telemetry/otel.ts";
import { computeReport, type ReportInput } from "../src/report/report.ts";

const at = (min: number) => new Date(Date.UTC(2030, 0, 1, 0, min)).toISOString();

const request = (id: string, over: Partial<RequestView["state"]> = {}, acceptedMin?: number) =>
  ({
    id,
    title: id,
    valid: true,
    problems: [],
    createdBy: `RECEIVE:${id}`,
    beadsStatus: "open",
    acceptedAt: acceptedMin === undefined ? undefined : at(acceptedMin),
    state: {
      st: "Accepted",
      crit: "c",
      due: at(600),
      rejections: 0,
      wh: 0,
      received: true,
      ...over,
    },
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
  // the registry must be known: an empty one means no session is known to have been audited
  sessions: [{ id: "o1", telemetryId: "o1" }],
  ticksObserved: 0,
  supplied: { l3UserEventsObserved: true },
  ...over,
});

const run = (key: string, malformed: number, missing: string[] = []): AuditRecord => ({
  type: "audit_run",
  key,
  at: at(1),
  sessions: [{ session: "o1", unclassified: 0, malformed } as never],
  missing,
});

const row = (input: ReportInput, id: string) => computeReport(input).find((r) => r.id === id)!;
const value = (input: ReportInput, id: string) => row(input, id).value;

Deno.test("R2: another request's wh:2 does not turn missing counts into zeros", () => {
  const rs = [request("r1", { wh: 2 }, 100), request("r2", {}, 100)];
  // audit coverage incomplete (a session's transcript was not read): R3 fails on r1, R2 unknown
  const input = base({
    requests: rs,
    events: received(["r1", "r2"]),
    audit: [run("a", 0, ["w9"])],
  });
  assertEquals(value(input, "R3"), "fail");
  assertEquals(value(input, "R2"), "unknown");
  // coverage complete: counts of r2 are known zero; R2 is computed on its own evidence
  const full = base({ requests: rs, events: received(["r1", "r2"]), audit: [run("a", 0)] });
  assertEquals(value(full, "R2"), 0.5);
  // an invalid request has no known count
  const bad = { ...request("r3"), valid: false } as RequestView;
  assertEquals(
    value(
      base({ requests: [...rs, bad], events: received(["r1", "r2"]), audit: [run("a", 0)] }),
      "R2",
    ),
    "unknown",
  );
});

Deno.test("R2: an unmatched intervention makes the counts unknown", () => {
  const turn: AuditRecord = {
    type: "human_turn",
    key: "t1",
    session: "o1",
    at: at(5),
    text_hash: "h",
    source: "user",
    request: null,
  };
  const rs = [request("r1", {}, 100), request("r2", {}, 100)]; // two open: the turn is unmatched
  const input = base({ requests: rs, events: received(["r1", "r2"]), audit: [run("a", 0), turn] });
  assertEquals(value(input, "R2"), "unknown");
});

Deno.test("malformed transcript lines of ANY run make R2, R3, R15 unknown; a clean later run does not recover", () => {
  const rs = [request("r1", {}, 100)];
  const events = received(["r1"]);
  const ok = base({ requests: rs, events, audit: [run("a", 0)] });
  assertEquals([value(ok, "R2"), value(ok, "R3"), value(ok, "R15")], [1, "pass", "pass"]);
  const dirty = base({ requests: rs, events, audit: [run("a", 3), run("b", 0)] });
  assertEquals([value(dirty, "R2"), value(dirty, "R3"), value(dirty, "R15")], [
    "unknown",
    "unknown",
    "unknown",
  ]);
  assertEquals(row(dirty, "R2").evidence.malformedLines, 3);
  assertEquals(row(dirty, "R3").evidence.malformedLines, 3);
});

const cost = (session: string) =>
  JSON.stringify({
    resourceMetrics: [{
      scopeMetrics: [{
        metrics: [{
          name: "claude_code.cost.usage",
          sum: {
            aggregationTemporality: 1,
            dataPoints: [{
              asDouble: 2,
              attributes: [{ key: "session.id", value: { stringValue: session } }],
            }],
          },
        }],
      }],
    }],
  });
const tokens = (session: string) =>
  JSON.stringify({
    resourceMetrics: [{
      scopeMetrics: [{
        metrics: [{
          name: "claude_code.token.usage",
          sum: {
            aggregationTemporality: 1,
            dataPoints: [{
              asDouble: 10,
              attributes: [
                { key: "session.id", value: { stringValue: session } },
                { key: "type", value: { stringValue: "input" } },
              ],
            }],
          },
        }],
      }],
    }],
  });

Deno.test("R8/R11: a session with tokens but no cost points has unobserved cost, not USD 0", () => {
  const sessions = [{ id: "w1", telemetryId: "s1" }, { id: "w2", telemetryId: "s2" }];
  const requests = [request("r1", {}, 100)];
  const supplied = { baselineCostPerRequestUsd: 5, baselineTokensPerTask: 100 };
  const events = received(["r1"]);
  const tokOnly = parseTelemetry([cost("s1"), tokens("s1"), tokens("s2")].join("\n"));
  const r8 = row(base({ requests, events, sessions, telemetry: tokOnly, supplied }), "R8");
  assertEquals(r8.value, "unknown");
  assertEquals(r8.observed, false);
  assertEquals(
    (r8.evidence.telemetryHealth as { sessionsLackingCost: string[] }).sessionsLackingCost,
    ["w2"],
  );
  assertEquals(
    row(base({ requests, events, sessions, telemetry: tokOnly, supplied }), "R7").evidence
      .telemetryCostUsd,
    "unknown",
  );
  // all sessions have cost: the figure is observed
  const full = parseTelemetry([cost("s1"), cost("s2")].join("\n"));
  const ok = row(base({ requests, events, sessions, telemetry: full, supplied }), "R8");
  assertEquals([ok.value, ok.observed], ["pass", true]);
  // the other way round: cost without token points leaves tokens unobserved
  const costOnly = parseTelemetry([cost("s1"), cost("s2"), tokens("s1")].join("\n"));
  const r7 = row(base({ requests, events, sessions, telemetry: costOnly, supplied }), "R7");
  assertEquals(r7.evidence.telemetryTokens, "unknown");
  assertEquals(r7.evidence.telemetryCostUsd, 4);
});

Deno.test("every row carries an observed basis and an unobserved row is never a computed value", () => {
  const rows = computeReport(
    base({ requests: [request("r1", {}, 100)], events: received(["r1"]) }),
  );
  for (const r of rows) {
    assertEquals(typeof r.observed, "boolean", r.id);
    if (!r.observed) assertEquals(r.value === "unknown" || r.value === "n/a", true, r.id);
  }
});

Deno.test("R8: an invalid request task makes the accepted-request denominator unknown", () => {
  const sessions = [{ id: "w1", telemetryId: "s1" }];
  const bad = { ...request("r2"), valid: false } as RequestView;
  const telemetry = parseTelemetry(cost("s1"));
  assertEquals(
    value(base({ requests: [request("r1", {}, 100), bad], sessions, telemetry }), "R8"),
    "unknown",
  );
});
