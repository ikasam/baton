// fix36: R2/R3/R15 consume the user-authored L3 events themselves (`--l3-events`); a boolean
// `l3UserEventsObserved` unlocks nothing and the CLI rejects it.

import { assertEquals } from "./deps.ts";
import { tempDir } from "./scratch_db.ts";
import type { AuditRecord } from "../src/audit/audit.ts";
import type { IssuedEvent, LogEvent } from "../src/log/actions.ts";
import type { RequestView } from "../src/request/store.ts";
import { type CliContext, run } from "../src/cli/main.ts";
import {
  computeReport,
  type L3Event,
  type ReportInput,
  validateL3Events,
  validateSupplied,
} from "../src/report/report.ts";

const at = (min: number) => new Date(Date.UTC(2030, 0, 1, 0, min)).toISOString();

const request = (id: string): RequestView =>
  ({
    id,
    title: id,
    valid: true,
    problems: [],
    createdBy: `RECEIVE:${id}`,
    beadsStatus: "open",
    acceptedAt: at(100),
    state: { st: "Accepted", crit: "c", due: at(600), rejections: 0, wh: 0, received: true },
  }) as RequestView;

const received: LogEvent[] = [{
  type: "receive_class",
  action: "r1",
  session: "o1",
  turn: "turn-r1",
  token: "new_request",
  request: "r1",
  at: at(0),
}];

const covered: AuditRecord = {
  type: "audit_run",
  key: "run1",
  at: at(1),
  sessions: [{ session: "o1", unclassified: 0, malformed: 0 } as never],
  missing: [],
};

const base = (over: Partial<ReportInput> = {}): ReportInput => ({
  now: at(1000),
  events: received,
  audit: [covered],
  requests: [request("r1")],
  telemetry: undefined,
  sessions: [{ id: "o1", telemetryId: "o1" }],
  ticksObserved: 0,
  supplied: {},
  ...over,
});

const row = (i: ReportInput, id: string) => computeReport(i).find((r) => r.id === id)!;

const ev = (id: string, min: number, over: Partial<L3Event> = {}): L3Event => ({
  id,
  at: at(min),
  kind: "comment",
  task: "t1",
  request: "r1",
  ...over,
});

const issuedFor = (id: string, min: number, refs: string[], task = "t1"): IssuedEvent => ({
  type: "issued",
  id,
  role: "orchestrator",
  session: "o1",
  task,
  kind: "WORK",
  commands: [],
  accepts: [],
  input: {},
  refs,
  issued_at: at(min),
} as IssuedEvent);

Deno.test("the boolean l3UserEventsObserved unlocks nothing: R2, R3, R15 stay unknown", () => {
  const input = base({ supplied: { l3UserEventsObserved: true } });
  for (const id of ["R2", "R3", "R15"]) assertEquals(row(input, id).value, "unknown", id);
  assertEquals(validateSupplied({ l3UserEventsObserved: true }).invalid, ["l3UserEventsObserved"]);
  // without the events input the rows are unknown; with it (even empty) they are computed
  const none = base();
  for (const id of ["R2", "R3", "R15"]) assertEquals(row(none, id).value, "unknown", id);
  const empty = base({ l3Events: [] });
  assertEquals(row(empty, "R3").value, "pass");
  assertEquals(row(empty, "R2").value, 1);
});

Deno.test("R3/R2 count L3 events per request, unmatched go to the list", () => {
  const cases: {
    name: string;
    events: L3Event[];
    r3: string;
    r2: string | number;
    total: number;
    unmatched: string[];
  }[] = [
    { name: "none", events: [], r3: "pass", r2: 1, total: 0, unmatched: [] },
    { name: "one", events: [ev("c1", 10)], r3: "pass", r2: 0, total: 1, unmatched: [] },
    {
      name: "two on one request",
      events: [ev("c1", 10), ev("c2", 20)],
      r3: "fail",
      r2: 0,
      total: 2,
      unmatched: [],
    },
    {
      name: "no request field",
      events: [ev("c1", 10, { request: undefined })],
      r3: "unknown",
      r2: "unknown",
      total: 1,
      unmatched: ["c1"],
    },
    {
      name: "request the store does not know",
      events: [ev("c1", 10, { request: "zzz" })],
      r3: "unknown",
      r2: "unknown",
      total: 1,
      unmatched: ["c1"],
    },
  ];
  for (const c of cases) {
    const r3 = row(base({ l3Events: c.events }), "R3");
    assertEquals(r3.value as unknown, c.r3, c.name);
    assertEquals(r3.evidence.unmatchedIds, c.unmatched, c.name);
    assertEquals(r3.evidence.total, c.total, c.name);
    assertEquals(row(base({ l3Events: c.events }), "R2").value, c.r2, c.name);
  }
});

Deno.test("R15: an L3 event needs the owner's next action to reference it", () => {
  const cases: { name: string; events: IssuedEvent[]; l3: L3Event[]; value: string }[] = [
    {
      name: "referenced",
      events: [issuedFor("a1", 20, ["c1"])],
      l3: [ev("c1", 10)],
      value: "pass",
    },
    {
      name: "missed by the next action",
      events: [issuedFor("a1", 20, [])],
      l3: [ev("c1", 10)],
      value: "fail",
    },
    {
      name: "only a later action references it",
      events: [issuedFor("a1", 20, []), issuedFor("a2", 30, ["c1"])],
      l3: [ev("c1", 10)],
      value: "fail",
    },
    { name: "no action since", events: [], l3: [ev("c1", 10)], value: "unknown" },
    {
      name: "action for another task is not the owner's next",
      events: [issuedFor("a1", 20, [], "other")],
      l3: [ev("c1", 10, { request: undefined })],
      value: "unknown",
    },
    { name: "no events at all", events: [], l3: [], value: "pass" },
  ];
  for (const c of cases) {
    const r = row(base({ events: [...received, ...c.events], l3Events: c.l3 }), "R15");
    assertEquals(r.value as unknown, c.value, c.name);
  }
  const miss = row(
    base({ events: [...received, issuedFor("a1", 20, [])], l3Events: [ev("c1", 10)] }),
    "R15",
  );
  assertEquals(miss.evidence.unreferenced, ["c1"]);
});

Deno.test("validateL3Events: a malformed event makes the whole input unobserved", () => {
  assertEquals(validateL3Events(undefined), { events: undefined, invalid: [] });
  assertEquals(validateL3Events({}).events, undefined);
  const bad = validateL3Events([ev("c1", 1), { id: "x" }]);
  assertEquals(bad.events, undefined);
  assertEquals(bad.invalid, ["[1]"]);
  assertEquals(row(base({ l3Events: [ev("c1", 1), { id: "x" }] }), "R3").value, "unknown");
  assertEquals(validateL3Events([ev("c1", 1), ev("c1", 2)]).events!.length, 1);
});

Deno.test("CLI: --supplied with l3UserEventsObserved is rejected with a clear error", async () => {
  const err: string[] = [];
  const files: Record<string, string> = { "/sup.json": '{"l3UserEventsObserved":true}' };
  const ctx: CliContext = {
    out: () => {},
    err: (l) => err.push(l),
    env: () => undefined,
    clock: () => new Date(Date.UTC(2030, 0, 1)),
    newId: () => "x",
    makeStore: () => {
      throw new Error("no store");
    },
    readFile: (p: string) => Promise.resolve(files[p]),
  } as CliContext;
  const dir = await tempDir();
  try {
    const code = await run(["report", "--state-dir", dir, "--supplied", "/sup.json"], ctx);
    assertEquals(code !== 0, true);
    assertEquals(err.join("\n").includes("--l3-events"), true, err.join("\n"));
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
