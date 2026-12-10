// L6 (bt-rcq.29): the registry never deletes a session; a session that an L1 action names but L6
// does not hold (one that predates registration at `next`) is listed in R10's coverage evidence.

import { assertEquals } from "./deps.ts";
import type { IssuedEvent } from "../src/log/actions.ts";
import { type SessionRecord, SessionRegistry } from "../src/log/sessions.ts";
import { computeReport } from "../src/report/report.ts";
import { tempDir } from "./scratch_db.ts";

const rec = (id: string, state: SessionRecord["state"]): SessionRecord => ({
  id,
  runtime: "self",
  handle: "",
  cwd: "",
  env: {},
  model: "",
  agent_definition: "orchestrator",
  role: "orchestrator",
  state,
});

Deno.test("L6: a session that leaves is recorded as retired, never removed from the registry", async () => {
  const dir = await tempDir();
  try {
    const reg = new SessionRegistry(`${dir}/sessions.json`);
    await reg.upsert(rec("o-1", "working"));
    await reg.upsert(rec("w-1", "working"));
    await reg.upsert(rec("o-1", "retired"));
    assertEquals(
      (await reg.list()).map((s) => [s.id, s.state]).sort(),
      [["o-1", "retired"], ["w-1", "working"]],
    );
    // there is no removal on the registry: it only upserts and reads
    assertEquals(
      Object.getOwnPropertyNames(SessionRegistry.prototype).filter((n) =>
        /remov|delet|prune/i.test(n)
      ),
      [],
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("R10 coverage lists the sessions L1 names that L6 does not hold", () => {
  const issued = (session: string): IssuedEvent => ({
    type: "issued",
    id: `a-${session}`,
    role: "orchestrator",
    session,
    kind: "WAIT",
    commands: [],
    accepts: ["none"],
    input: {},
    issued_at: "2030-01-01T00:00:00.000Z",
  });
  const rows = computeReport({
    now: "2030-01-02T00:00:00.000Z",
    events: [issued("pilot-orch-old"), issued("o-1")],
    audit: [],
    requests: [],
    telemetry: undefined,
    sessions: [{ id: "o-1", telemetryId: "o-1" }],
    ticksObserved: 0,
    supplied: {},
  });
  const cov = (rows.find((r) => r.id === "R10")!.evidence as {
    coverage: { sessionsInL1NotInL6: string[] };
  }).coverage;
  assertEquals(cov.sessionsInL1NotInL6, ["pilot-orch-old"]);
});
