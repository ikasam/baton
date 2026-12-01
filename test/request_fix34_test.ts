// fix34: two human turns before the first `next`: that RECEIVE accounts for both (R15 evidence)
// while each turn is still classified once, one token per next/done cycle.

import { assert, assertEquals } from "./deps.ts";
import { AuditStore } from "../src/audit/audit.ts";
import { type CliContext, run } from "../src/cli/main.ts";
import { ActionLog } from "../src/log/actions.ts";
import { computeReport } from "../src/report/report.ts";
import { BeadsStore } from "../src/store/beads.ts";
import { tempDir } from "./scratch_db.ts";

const summary = {
  newHumanTurns: 0,
  newOffTable: 0,
  matchedCommands: 0,
  unclassified: 0,
  deliveriesMatched: 0,
  missing: [],
  sessions: [],
};

Deno.test("two pending turns: one RECEIVE refs both, each classified once, R15 passes", async () => {
  const stateDir = await tempDir();
  try {
    let tick = 0;
    let n = 0;
    const out: string[] = [];
    const ctx: CliContext = {
      out: (l) => out.push(l),
      err: () => {},
      env: (k) => k === "HOME" ? "/nonexistent-home" : undefined,
      clock: () => new Date(Date.UTC(2030, 0, 1, 0, tick++)),
      newId: () => `a-${++n}`,
      makeStore: (o) => new BeadsStore(o),
      runAudit: () => Promise.resolve(summary),
    };
    const turn = (key: string, at: string) => ({
      type: "human_turn" as const,
      key,
      session: "o1",
      at,
      text_hash: "h",
      source: "user" as const,
      request: null,
    });
    await new AuditStore(stateDir).append([
      turn("t1", "2029-12-31T00:00:00.000Z"),
      turn("t2", "2029-12-31T00:01:00.000Z"),
    ]);
    const next = () =>
      run(["next", "--as", "orchestrator", "--session", "o1", "--state-dir", stateDir], ctx);
    const done = (id: string) =>
      run(["done", id, "--result", "return", "--state-dir", stateDir], ctx);

    assertEquals(await next(), 0);
    assertEquals(await done("a-1"), 0);
    assertEquals(await next(), 0);
    assertEquals(await done("a-2"), 0);
    const log = new ActionLog(`${stateDir}/actions.jsonl`, ctx.clock);
    const events = await log.events();
    const issued = events.flatMap((e) => e.type === "issued" && e.kind === "RECEIVE" ? [e] : []);
    assertEquals(issued.map((e) => e.detail), ["t1", "t2"]);
    assertEquals(issued[0].refs, ["t1", "t2"]);
    assertEquals(issued[1].refs, ["t2"]);
    const classes = events.flatMap((e) => e.type === "receive_class" ? [e.turn] : []);
    assertEquals(classes.sort(), ["t1", "t2"]);
    // a third `next` has no turn left to receive
    assertEquals(await next(), 0);
    assert(
      !(await log.events()).some((e) =>
        e.type === "issued" && e.kind === "RECEIVE" && e.id === "a-3"
      ),
    );

    const rows = computeReport({
      now: "2030-01-02T00:00:00.000Z",
      events,
      audit: await new AuditStore(stateDir).records(),
      requests: undefined,
      telemetry: undefined,
      sessions: [],
      ticksObserved: 0,
      supplied: {},
    });
    const r15 = rows.find((r) => r.id === "R15")!;
    assertEquals((r15.evidence as { unreferenced: string[] }).unreferenced, []);
    assertEquals((r15.evidence as { referenced: number }).referenced, 2);
  } finally {
    await Deno.remove(stateDir, { recursive: true });
  }
});
