// The beads store's EPIC methods (PR B) against a real bd on a scratch database: createChild,
// addBlocker, listChildren (status, external_ref, plan mark, blockers) and the close `epic close`
// applies. Skipped without bd / the root.
import { assert, assertEquals } from "./deps.ts";
import { BeadsStore } from "../src/store/beads.ts";
import { bd, createIssue, scratchDb, scratchSkipReason } from "./scratch_db.ts";

const skip = await scratchSkipReason();
if (skip) console.log(`store epic test skipped: ${skip}`);

Deno.test({
  name: "beads store (real bd): an epic's children are created, linked, listed and the epic closed",
  ignore: !!skip,
  fn: async () => {
    const db = await scratchDb();
    assert(typeof db !== "string");
    try {
      const store = new BeadsStore({ beadsDir: db.beadsDir, session: "baton" });
      // an epic the session owns and has started (what `epic close` requires)
      const epic = await createIssue(db, "the epic", "-t", "epic");
      await bd(
        db,
        "update",
        epic,
        "-s",
        "in_progress",
        "-a",
        "baton",
        "--set-metadata",
        "status_started=true",
      );
      assertEquals(await store.listChildren!(epic), []);
      assertEquals(await store.listChildren!("t-nope"), null);

      const a = await store.createChild!(epic, {
        title: "child one",
        description: "first",
        labels: ["lane-x"],
        plan: "h1:0",
      });
      const b = await store.createChild!(epic, {
        title: "child two",
        description: "second",
        plan: "h1:1",
      });
      await store.addBlocker!(b, a);
      await store.addBlocker!(b, a); // idempotent

      for (const id of [a, b]) {
        const t = await store.getDispatchTask!(id);
        assertEquals([t?.status, t?.assignee], ["Open", ""], id);
        assertEquals(t?.chain.map((c) => c.id), [epic], id);
      }
      assertEquals((await store.getDispatchTask!(a))?.labels, ["lane-x"]);
      assertEquals((await store.getDispatchTask!(b))?.labels, []);

      // created PENDING: the raw metadata holds the pending mark only, and the child is listed
      // (so a resume finds it) but is not dispatchable (`planned` unset)
      const shown = JSON.parse(await bd(db, "show", a, "--json"));
      const row = Array.isArray(shown) ? shown[0] : shown;
      assertEquals(row.metadata?.baton_plan_pending, "h1:0");
      assertEquals(row.metadata?.baton_plan, undefined);
      for (const id of [a, b]) {
        assertEquals((await store.getDispatchTask!(id))?.planned, undefined, id);
        const open = (await store.listUnassignedOpen!()).find((t) => t.id === id);
        assertEquals(open?.planned, undefined, id);
      }
      let pending = await store.listChildren!(epic);
      assertEquals(pending?.map((k) => [k.plan, k.planned]), [["h1:0", false], ["h1:1", false]]);

      // the commit: markPlanned makes a child dispatchable, and is idempotent
      await store.markPlanned!(a, "h1:0");
      await store.markPlanned!(a, "h1:0");
      assertEquals((await store.getDispatchTask!(a))?.planned, true);
      assertEquals((await store.getDispatchTask!(b))?.planned, undefined);
      assertEquals((await store.listUnassignedOpen!()).find((t) => t.id === a)?.planned, true);
      pending = await store.listChildren!(epic);
      assertEquals(pending?.map((k) => [k.plan, k.planned]), [["h1:0", true], ["h1:1", false]]);
      await store.markPlanned!(b, "h1:1");

      await bd(db, "update", a, "--external-ref", "gh-pr-7");
      let kids = await store.listChildren!(epic);
      assertEquals(kids?.map((k) => k.id).sort(), [a, b].sort());
      const ka = kids!.find((k) => k.id === a)!;
      const kb = kids!.find((k) => k.id === b)!;
      assertEquals(
        [ka.status, ka.closed, ka.externalRef, ka.plan, ka.blockers],
        ["open", false, "gh-pr-7", "h1:0", []],
      );
      assertEquals(
        [kb.status, kb.closed, kb.externalRef, kb.plan, kb.blockers],
        ["open", false, undefined, "h1:1", [a]],
      );

      // a closed child is still listed
      await bd(db, "close", a);
      kids = await store.listChildren!(epic);
      assertEquals(kids!.find((k) => k.id === a)?.closed, true);
      assertEquals(kids!.find((k) => k.id === a)?.blockers, []);
      assertEquals(kids!.find((k) => k.id === b)?.blockers, [a]); // closed blockers are kept
      await bd(db, "close", b);

      // the close `epic close` applies
      const view = await store.getTask(epic);
      assertEquals([view?.type, view?.state.status, view?.state.assignee], [
        "epic",
        "InProgress",
        "AgentA",
      ]);
      const out = await store.apply(epic, {
        name: "close",
        params: { actor: "AgentA", holder_gone: false, recheck: false },
      });
      assert(out.ok, JSON.stringify(out));
      assertEquals((await store.getTask(epic))?.state.status, "Closed");
      assertEquals(JSON.parse(await bd(db, "show", epic, "--json"))[0].status, "closed");
    } finally {
      await db.dispose();
    }
  },
});
