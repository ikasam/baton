// L7 reader (spec §1): the harness's own OpenTelemetry metrics as a local collector wrote them
// (src/telemetry/otelcol.example.yaml: OTLP receiver -> file exporter, one OTLP JSON
// `ExportMetricsServiceRequest` per line). Per session: tokens by type and cost in USD.
//
// Nothing here starts a collector (day start step S9 does). Absent data is `unknown`, never 0.

/**
 * The ONLY place that names the harness's metrics and attributes. Names are taken from the
 * Claude Code monitoring documentation (code.claude.com/docs/en/monitoring-usage: metrics
 * `claude_code.token.usage` with attribute `type` = input | output | cacheRead | cacheCreation,
 * `claude_code.cost.usage` in USD, attribute `session.id`).
 * UNVERIFIED against real emitted output: no collector ran in this build. If a name differs,
 * change it here only. Metric names not in this table are ignored.
 */
export const METRIC_NAMES = {
  tokens: "claude_code.token.usage",
  cost: "claude_code.cost.usage",
} as const;
export const ATTR_SESSION = "session.id";
export const ATTR_TOKEN_TYPE = "type";
export const TOKEN_TYPES = ["input", "output", "cacheRead", "cacheCreation"] as const;
export type TokenType = typeof TOKEN_TYPES[number];

export interface SessionUsage {
  session: string;
  tokens: Record<TokenType, number>;
  tokensTotal: number;
  costUsd: number;
  /** True only when at least one usable token point was seen: `tokensTotal` 0 without it is unknown. */
  tokensObserved: boolean;
  /** True only when at least one usable cost point was seen: `costUsd` 0 without it is unknown. */
  costObserved: boolean;
}

export interface Telemetry {
  /** False when the file does not exist or held no usable data point at all: all of it unknown. */
  observed: boolean;
  sessions: Map<string, SessionUsage>;
  /** Lines that were not JSON (a torn tail of a crash); counted, never fatal. */
  badLines: number;
  /** Data points of a known metric that could not be used (no value, no session id, bad type). */
  droppedPoints: number;
}

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
const arr = (v: unknown): unknown[] => Array.isArray(v) ? v : [];

function attrMap(list: unknown): Map<string, string> {
  const m = new Map<string, string>();
  for (const a of arr(list)) {
    if (!isObj(a) || typeof a.key !== "string" || !isObj(a.value)) continue;
    const v = a.value;
    const raw = v.stringValue ?? v.intValue ?? v.doubleValue ?? v.boolValue;
    if (raw !== undefined) m.set(a.key, String(raw));
  }
  return m;
}

function pointValue(p: Json): number | undefined {
  const raw = p.asDouble ?? p.asInt;
  const n = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw) : NaN;
  return Number.isFinite(n) ? n : undefined;
}

interface Series {
  session: string;
  metric: "tokens" | "cost";
  type?: TokenType;
  /** Remaining attributes, so two models or sources of one session are separate series. */
  key: string;
  delta: number;
  /** Latest cumulative point per interval (keyed by start time). */
  cumulative: Map<string, { at: bigint; value: number }>;
}

/** Parse the lines of an OTLP-JSON metrics file. Pure. */
export function parseTelemetry(text: string): Telemetry {
  const series = new Map<string, Series>();
  let badLines = 0;
  let droppedPoints = 0;
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    let doc: unknown;
    try {
      doc = JSON.parse(line);
    } catch {
      badLines++;
      continue;
    }
    if (!isObj(doc)) continue;
    for (const rm of arr(doc.resourceMetrics)) {
      if (!isObj(rm)) continue;
      const resAttrs = attrMap(isObj(rm.resource) ? rm.resource.attributes : undefined);
      for (const sm of arr(rm.scopeMetrics)) {
        if (!isObj(sm)) continue;
        for (const m of arr(sm.metrics)) {
          if (!isObj(m) || typeof m.name !== "string") continue;
          const kind = m.name === METRIC_NAMES.tokens
            ? "tokens"
            : m.name === METRIC_NAMES.cost
            ? "cost"
            : undefined;
          if (!kind || !isObj(m.sum)) continue; // unknown metric names are ignored
          // OTLP: 1 = DELTA, 2 = CUMULATIVE (also as the enum name). Unspecified: treat as delta.
          const t = m.sum.aggregationTemporality;
          const cumulative = t === 2 || t === "AGGREGATION_TEMPORALITY_CUMULATIVE";
          for (const p of arr(m.sum.dataPoints)) {
            if (!isObj(p)) {
              droppedPoints++;
              continue;
            }
            const v = pointValue(p);
            if (v === undefined) {
              droppedPoints++;
              continue;
            }
            const attrs = new Map([...resAttrs, ...attrMap(p.attributes)]);
            const session = attrs.get(ATTR_SESSION);
            if (!session) { // no session id: cannot be attributed
              droppedPoints++;
              continue;
            }
            let type: TokenType | undefined;
            if (kind === "tokens") {
              const ty = attrs.get(ATTR_TOKEN_TYPE);
              if (!ty || !(TOKEN_TYPES as readonly string[]).includes(ty)) {
                droppedPoints++;
                continue;
              }
              type = ty as TokenType;
            }
            const rest = [...attrs].filter(([k]) => k !== ATTR_SESSION && k !== ATTR_TOKEN_TYPE)
              .sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, x]) => `${k}=${x}`).join("|");
            const key = `${session}\0${kind}\0${type ?? ""}\0${rest}`;
            let s = series.get(key);
            if (!s) {
              series.set(
                key,
                s = { session, metric: kind, type, key, delta: 0, cumulative: new Map() },
              );
            }
            if (cumulative) {
              let at = 0n;
              try {
                at = BigInt(String(p.timeUnixNano ?? 0));
              } catch { /* keep 0 */ }
              // A counter reset starts a new interval (new start time): its value ADDS to the
              // earlier intervals; within one interval the latest cumulative value replaces.
              const start = String(p.startTimeUnixNano ?? "");
              const prev = s.cumulative.get(start);
              if (!prev || at >= prev.at) s.cumulative.set(start, { at, value: v });
            } else {
              s.delta += v;
            }
          }
        }
      }
    }
  }
  const sessions = new Map<string, SessionUsage>();
  for (const s of series.values()) {
    let u = sessions.get(s.session);
    if (!u) {
      u = {
        session: s.session,
        tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 },
        tokensTotal: 0,
        costUsd: 0,
        tokensObserved: false,
        costObserved: false,
      };
      sessions.set(s.session, u);
    }
    let value = s.delta;
    for (const c of s.cumulative.values()) value += c.value;
    if (s.metric === "cost") {
      u.costUsd += value;
      u.costObserved = true;
    } else {
      u.tokens[s.type!] += value;
      u.tokensTotal += value;
      u.tokensObserved = true;
    }
  }
  return { observed: sessions.size > 0, sessions, badLines, droppedPoints };
}

/** Read the collector's file. A missing file is `observed: false` (unknown), not an error. */
export async function readTelemetry(path: string): Promise<Telemetry> {
  let text: string;
  try {
    text = await Deno.readTextFile(path);
  } catch (e) {
    if (e instanceof Deno.errors.NotFound) {
      return { observed: false, sessions: new Map(), badLines: 0, droppedPoints: 0 };
    }
    throw e;
  }
  return parseTelemetry(text);
}
