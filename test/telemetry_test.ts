import { assertEquals } from "./deps.ts";
import { parseTelemetry, readTelemetry } from "../src/telemetry/otel.ts";

const attrs = (o: Record<string, string>) =>
  Object.entries(o).map(([key, v]) => ({ key, value: { stringValue: v } }));
const point = (v: number | string, a: Record<string, string>, t = "1") => ({
  attributes: attrs(a),
  timeUnixNano: t,
  ...(typeof v === "string" ? { asInt: v } : { asDouble: v }),
});
const line = (name: string, temporality: number, points: unknown[]) =>
  JSON.stringify({
    resourceMetrics: [{
      resource: { attributes: attrs({ "service.name": "claude-code" }) },
      scopeMetrics: [{
        metrics: [{ name, sum: { aggregationTemporality: temporality, dataPoints: points } }],
      }],
    }],
  });

Deno.test("delta points add up per session, token type and cost", () => {
  const text = [
    line("claude_code.token.usage", 1, [
      point("10", { "session.id": "s1", type: "input", model: "m" }),
      point("5", { "session.id": "s1", type: "output", model: "m" }),
      point("7", { "session.id": "s2", type: "input", model: "m" }),
    ]),
    line("claude_code.token.usage", 1, [
      point("3", { "session.id": "s1", type: "input", model: "m" }),
    ]),
    line("claude_code.cost.usage", 1, [
      point(0.25, { "session.id": "s1", model: "m" }),
      point(0.5, { "session.id": "s1", model: "m" }),
    ]),
  ].join("\n");
  const t = parseTelemetry(text);
  assertEquals(t.observed, true);
  const s1 = t.sessions.get("s1")!;
  assertEquals([s1.tokens.input, s1.tokens.output, s1.tokensTotal, s1.costUsd], [13, 5, 18, 0.75]);
  assertEquals(t.sessions.get("s2")!.costUsd, 0);
});

Deno.test("cumulative points take the latest value, not the sum", () => {
  const a = { "session.id": "s1", type: "input" };
  const t = parseTelemetry([
    line("claude_code.token.usage", 2, [point("100", a, "5")]),
    line("claude_code.token.usage", 2, [point("250", a, "9")]),
    line("claude_code.token.usage", 2, [point("120", a, "7")]), // older, arrives late
  ].join("\n"));
  assertEquals(t.sessions.get("s1")!.tokens.input, 250);
});

Deno.test("unknown metrics, unknown token types and points without a session are ignored", () => {
  const t = parseTelemetry([
    line("claude_code.session.count", 1, [point("1", { "session.id": "s1" })]),
    line("claude_code.token.usage", 1, [
      point("9", { "session.id": "s1", type: "bogus" }),
      point("9", { type: "input" }),
    ]),
    "{not json",
    "",
  ].join("\n"));
  assertEquals([t.observed, t.sessions.size, t.badLines], [false, 0, 1]);
});

Deno.test("a missing file is unobserved (unknown), not zero", async () => {
  const t = await readTelemetry(".scratch/does-not-exist.jsonl");
  assertEquals([t.observed, t.sessions.size], [false, 0]);
});
