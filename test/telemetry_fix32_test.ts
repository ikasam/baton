// fix32: a counter reset (new start time) adds to the earlier interval instead of replacing it.

import { assertEquals } from "./deps.ts";
import { parseTelemetry } from "../src/telemetry/otel.ts";

const line = (value: number, at: number, start: number, temporality = 2) =>
  JSON.stringify({
    resourceMetrics: [{
      scopeMetrics: [{
        metrics: [{
          name: "claude_code.cost.usage",
          sum: {
            aggregationTemporality: temporality,
            dataPoints: [{
              asDouble: value,
              timeUnixNano: String(at),
              startTimeUnixNano: String(start),
              attributes: [{ key: "session.id", value: { stringValue: "s1" } }],
            }],
          },
        }],
      }],
    }],
  });

const cost = (...lines: string[]) => parseTelemetry(lines.join("\n")).sessions.get("s1")!.costUsd;

Deno.test("cumulative: a new start time (counter reset) adds: $10 then $2 = $12", () => {
  assertEquals(cost(line(10, 100, 1), line(2, 200, 150)), 12);
});

Deno.test("cumulative: the same start time replaces: $10 then $12 = $12", () => {
  assertEquals(cost(line(10, 100, 1), line(12, 200, 1)), 12);
  assertEquals(cost(line(12, 200, 1), line(10, 100, 1)), 12); // file order does not matter
});

Deno.test("cumulative: three intervals sum their latest values; delta points still sum", () => {
  assertEquals(cost(line(5, 10, 1), line(7, 20, 1), line(3, 30, 25), line(4, 40, 35)), 14);
  assertEquals(cost(line(1, 10, 1, 1), line(2, 20, 1, 1)), 3);
});
