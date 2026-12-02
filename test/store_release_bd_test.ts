// The beads store's orchestrator `release` and `takeback` against a scratch database (S8 gives the
// task of a gone holder back to the unassigned open queue). Skipped without bd / the root.
import { assert, assertEquals } from "./deps.ts";
import { BeadsStore } from "../src/store/beads.ts";
import { bd, createIssue, scratchDb, scratchSkipReason } from "./scratch_db.ts";
import { daySetup } from "./day_support.ts";
import { dayEnd, nextAs, runToRunning } from "./day_start_support.ts";
import { type HandoffFile, writeHandoff } from "../src/day/handoff.ts";

const skip = await scratchSkipReason();
if (skip) console.log(`store release test skipped: ${skip}`);

const RELEASE = { name: "release", params: { actor: "Orch", holder_gone: true } } as const;

Deno.test({
  name: "beads store (real bd): release returns a gone holder's task to the open queue, guarded",
  ignore: !!skip,
  fn: async () => {
    const db = await scratchDb();
    assert(typeof db !== "string");
    try {
      const orch = new BeadsStore({ beadsDir: db.beadsDir, session: "baton" });
      const hooked = await createIssue(db, "hooked");
      await bd(db, "update", hooked, "-s", "hooked", "-a", "w9");
      const running = await createIssue(db, "in progress");
      await bd(
        db,
        "update",
        running,
        "-s",
        "in_progress",
        "-a",
        "w9",
        "--set-metadata",
        "status_started=true",
      );

      // the guard: another holder than the one read is stale, nothing is written
      const stale = await orch.apply(hooked, RELEASE, { expectAssignee: "w1" });
      assert(!stale.ok && stale.stale, JSON.stringify(stale));
      assertEquals((await orch.getDispatchTask!(hooked))?.assignee, "w9");
      // a release without a gone holder, or by a worker, is refused
      const notGone = await orch.apply(hooked, {
        name: "release",
        params: { actor: "Orch", holder_gone: false },
      });
      assert(!notGone.ok);
      assertEquals((await orch.getDispatchTask!(hooked))?.assignee, "w9");

      // hooked: back to open, unassigned, listed for the dispatch
      const a = await orch.apply(hooked, RELEASE, { expectAssignee: "w9" });
      assert(a.ok, JSON.stringify(a));
      const got = await orch.getDispatchTask!(hooked);
      assertEquals([got?.status, got?.assignee, got?.holder], ["Open", "", "none"]);
      assert((await orch.listUnassignedOpen!()).some((t) => t.id === hooked));
      // idempotent: it is not held any more, a second release is refused and changes nothing
      const again = await orch.apply(hooked, RELEASE, { expectAssignee: "w9" });
      assert(!again.ok);

      // in progress (started): open again, not started
      const b = await orch.apply(running, RELEASE, { expectAssignee: "w9" });
      assert(b.ok, JSON.stringify(b));
      if (b.ok) assertEquals([b.view.state.status, b.view.state.started], ["Open", false]);
      assert((await orch.listUnassignedOpen!()).some((t) => t.id === running));

      // takeback: the target must be the acting session
      const held2 = await createIssue(db, "hooked two");
      await bd(db, "update", held2, "-s", "hooked", "-a", "w9");
      const other = await orch.apply(held2, {
        name: "takeback",
        params: { actor: "Orch", to: "AgentB", holder_gone: true },
      });
      assert(!other.ok);
      const tb = await orch.apply(held2, {
        name: "takeback",
        params: { actor: "Orch", to: "AgentA", holder_gone: true },
      });
      assert(tb.ok, JSON.stringify(tb));
      assertEquals((await orch.getDispatchTask!(held2))?.assignee, "baton");
    } finally {
      await db.dispose();
    }
  },
});

Deno.test({
  name:
    "day start (real bd): S8 releases the task of a retired holder through the CLI wiring, then it is dispatched",
  ignore: !!skip,
  fn: async () => {
    const db = await scratchDb();
    assert(typeof db !== "string");
    const d = await daySetup();
    try {
      d.h.ctx.makeStore = (o) => new BeadsStore({ beadsDir: db.beadsDir, session: o.session });
      await dayEnd(d);
      const held = await createIssue(db, "held by a gone worker");
      await bd(db, "update", held, "-s", "hooked", "-a", "wr");
      const alive = await createIssue(db, "held by a live worker");
      await bd(db, "update", alive, "-s", "hooked", "-a", "wl");
      await d.addWorker("wr", "absent", "retired");
      await d.addWorker("wl", "idle", "working");
      const item = (id: string) => ({
        id: `held_task:${id}`,
        kind: "held_task" as const,
        ref: id,
        next_action: "x",
        consumed: false,
      });
      await writeHandoff(d.stateDir, {
        version: 1,
        record: "older",
        written_at: "2026-12-01T00:00:00Z",
        items: [item(held), item(alive)],
      });
      await runToRunning(d, "o2");
      const probe = new BeadsStore({ beadsDir: db.beadsDir, session: "probe" });
      const a = await probe.getDispatchTask!(held);
      assertEquals([a?.status, a?.assignee], ["Open", ""]);
      const b = await probe.getDispatchTask!(alive);
      assertEquals([b?.status, b?.assignee], ["Hooked", "wl"]);
      const h = await d.readJson("handoff.json") as HandoffFile;
      assertEquals(h.items.map((i) => i.outcome), ["open", "open"]);
      const rec = (await d.day()).record!;
      assertEquals((await d.execs(`day s8 ${rec} held_task:${held} reclaim`)).length, 2);
      assertEquals((await d.execs(`day s8 ${rec} held_task:${alive} reclaim`)).length, 0);
      // the released task is in the dispatch queue and the day-start session dispatches it
      const disp = await nextAs(d, "o2");
      assertEquals([disp.p.kind, disp.p.task], ["DISPATCH", held], disp.lines.join("\n"));
    } finally {
      await d.cleanup();
      await db.dispose();
    }
  },
});
