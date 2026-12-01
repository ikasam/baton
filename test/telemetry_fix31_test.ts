import { assertEquals } from "./deps.ts";
import { parseTelemetry } from "../src/telemetry/otel.ts";

const metric = (name: string, session: string, type?: string) =>
  JSON.stringify({
    resourceMetrics: [{
      scopeMetrics: [{
        metrics: [{
          name,
          sum: {
            aggregationTemporality: 1,
            dataPoints: [{
              asDouble: 1,
              attributes: [
                { key: "session.id", value: { stringValue: session } },
                ...(type ? [{ key: "type", value: { stringValue: type } }] : []),
              ],
            }],
          },
        }],
      }],
    }],
  });

Deno.test("observation is tracked per metric per session: absent cost is not USD 0", () => {
  const t = parseTelemetry([
    metric("claude_code.token.usage", "tok-only", "input"),
    metric("claude_code.cost.usage", "cost-only"),
    metric("claude_code.token.usage", "both", "output"),
    metric("claude_code.cost.usage", "both"),
  ].join("\n"));
  const g = (s: string) => {
    const u = t.sessions.get(s)!;
    return [u.tokensObserved, u.costObserved];
  };
  assertEquals(g("tok-only"), [true, false]);
  assertEquals(g("cost-only"), [false, true]);
  assertEquals(g("both"), [true, true]);
});
