// `baton session retire` of an orchestrator that ended without a day end (bt-2sh.7): its L6 record
// and open stall are closed, its pending input goes to the current orchestrator, and R15 reads the
// adopter's actions as the owner's. No bd.

import { assert, assertEquals } from "./deps.ts";
import { daySetup } from "./day_support.ts";
import type { D } from "./day_support.ts";
import { nextAs } from "./day_start_support.ts";
import { addTurn } from "./gate_flow_support.ts";
import { AuditStore } from "../src/audit/audit.ts";
import { ensureOrchestrator } from "../src/day/start.ts";
import { writeDay } from "../src/day/state.ts";
import { r15UserInputSeen } from "../src/report/metrics.ts";
import { openStall } from "../src/tick/stall.ts";

const retire = (d: D, id: string) => d.h.cli("session", "retire", id);
const stallOf = async (d: D, id: string) => openStall(await d.events(), id);

/** `o1` is told to RECEIVE a turn and ends without doing it. */
async function endedOrchestrator(d: D) {
  await addTurn(d.stateDir, "t-left", "o1", 1, "h1");
  assertEquals((await nextAs(d, "o1")).head, "ACTION RECEIVE t-left");
  // (the harness registers no orchestrator by itself)
  await ensureOrchestrator({ registry: d.registry }, "o1");
  assert(await stallOf(d, "o1"), "the premise: o1 has an open stall");
}

Deno.test("session retire: an ended orchestrator is closed and the current one gets its input", async () => {
  const d = await daySetup();
  try {
    await endedOrchestrator(d);
    await nextAs(d, "o2");

    const r = await retire(d, "o1");
    assertEquals(r.code, 0, r.errs.join("\n"));
    assertEquals(await d.sessionState("o1"), "retired");
    assertEquals(await stallOf(d, "o1"), undefined);

    const n = await nextAs(d, "o2");
    assertEquals(n.head, "ACTION RECEIVE t-left");
    assertEquals(
      (await d.events()).flatMap((e) => e.type === "session_adopt" ? [`${e.from}>${e.to}`] : []),
      ["o1>o2"],
    );

    // a turn the ended session got after its last action: R15 reads the adopter's RECEIVE of it
    await d.done(n.p.id, "other");
    await new AuditStore(d.stateDir).append([{
      type: "human_turn",
      key: "t-late",
      session: "o1",
      at: d.h.ctx.clock().toISOString(),
      text_hash: "h2",
      source: "user",
      request: null,
    }]);
    const late = await nextAs(d, "o2");
    assertEquals(late.head, "ACTION RECEIVE t-late");
    d.h.ctx.bdRunner = () => Promise.resolve({ code: 0, stdout: "[]", stderr: "" });
    const report = await d.h.cli("report");
    assertEquals(report.code, 0, report.errs.join("\n"));
    const r15 = (JSON.parse(report.lines[0]) as {
      rows: { id: string; evidence: { unreferenced: string[]; pending: number } }[];
    }).rows.find((x) => x.id === "R15")!;
    assertEquals([r15.evidence.unreferenced, r15.evidence.pending], [[], 0]);

    const again = await retire(d, "o1");
    assertEquals(again.code, 0, again.errs.join("\n"));
    assertEquals(again.lines, ["ok: o1 is already retired"]);
  } finally {
    await d.cleanup();
  }
});

Deno.test("session retire: the orchestrator nobody has succeeded is refused, nothing written", async () => {
  const d = await daySetup();
  try {
    await endedOrchestrator(d);
    const before = (await d.events()).length;
    const r = await retire(d, "o1");
    assertEquals(r.code, 1);
    assert(r.errs.some((e) => e.includes("may be the current orchestrator")), r.errs.join("\n"));
    assertEquals(await d.sessionState("o1"), "working");
    assertEquals((await d.events()).length, before);
  } finally {
    await d.cleanup();
  }
});

Deno.test("session retire: a rerun after the adoption event alone still closes the open action", async () => {
  const d = await daySetup();
  try {
    await endedOrchestrator(d);
    await nextAs(d, "o2");
    // an interrupted run: `session_adopt` written, the `superseded` close not
    await d.deps().log.adopt({ from: "o1", to: "o2", record: "r" });
    const r = await retire(d, "o1");
    assertEquals(r.code, 0, r.errs.join("\n"));
    assertEquals((await nextAs(d, "o2")).head, "ACTION RECEIVE t-left");
  } finally {
    await d.cleanup();
  }
});

Deno.test("session retire: refuses a stopped successor, a session with no action, a day step in progress", async () => {
  const d = await daySetup();
  try {
    await endedOrchestrator(d);
    await nextAs(d, "o2");
    await ensureOrchestrator({ registry: d.registry }, "o3");
    assertEquals((await retire(d, "o3")).code, 1, "o3 was never issued an action");

    await ensureOrchestrator({ registry: d.registry }, "o2");
    const o2 = (await d.registry.get("o2"))!;
    await d.registry.upsert({ ...o2, state: "stopped" });
    assertEquals((await retire(d, "o1")).code, 1, "the only successor is stopped");

    await d.registry.upsert({ ...o2, state: "working" });
    await writeDay(d.stateDir, { ...(await d.day()), phase: "S3", record: "r", orch: "o1" });
    const r = await retire(d, "o1");
    assertEquals(r.code, 1);
    assert(r.errs.some((e) => e.includes("finish it first")), r.errs.join("\n"));
    assertEquals(await d.sessionState("o1"), "working");
  } finally {
    await d.cleanup();
  }
});

Deno.test("session retire: a predecessor already retired with its stall open is completed", async () => {
  const d = await daySetup();
  try {
    await endedOrchestrator(d);
    await d.registry.upsert({ ...(await d.registry.get("o1"))!, state: "retired" });
    const r = await retire(d, "o1");
    assertEquals(r.code, 0, r.errs.join("\n"));
    assertEquals(await stallOf(d, "o1"), undefined);
  } finally {
    await d.cleanup();
  }
});

Deno.test("R15: an adopter's action counts for the owner's input only from the adoption on", () => {
  const at = (n: number) => new Date(Date.UTC(2026, 11, 2, 0, n)).toISOString();
  const input = { id: "t", owner: "o1", at: at(1) };
  const action = { session: "o2", issued_at: at(3), refs: ["t"] };
  const run = (since?: number) =>
    r15UserInputSeen(
      [{ ...input, ...(since === undefined ? {} : { heirs: new Map([["o2", at(since)]]) }) }],
      [action],
      { coverageComplete: true },
    );
  assertEquals(run().pending, ["t"]);
  assertEquals(run(2).referenced, ["t"]);
  assertEquals(run(4).pending, ["t"]);
});
