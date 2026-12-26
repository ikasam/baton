// The beads store's dispatch side against a scratch database: the unassigned-open list with
// labels, type and ancestors, and the guarded `handoff` write. Skipped without bd / the root.
import { assert, assertEquals } from "./deps.ts";
import { BeadsStore } from "../src/store/beads.ts";
import { bd, createIssue, scratchDb, scratchSkipReason } from "./scratch_db.ts";

const skip = await scratchSkipReason();
if (skip) console.log(`store dispatch test skipped: ${skip}`);

Deno.test({
  name: "beads store: listUnassignedOpen carries labels, type and ancestors; handoff is guarded",
  ignore: !!skip,
  fn: async () => {
    const db = await scratchDb();
    assert(typeof db !== "string");
    try {
      const epic = await createIssue(db, "the epic", "-t", "epic");
      const child = await createIssue(db, "a child", "--parent", epic, "-l", "model:opus");
      const gate = await createIssue(db, "a gate", "-t", "gate");
      const held = await createIssue(db, "held");
      await bd(db, "update", held, "-s", "hooked", "-a", "w-9");
      const reply = await createIssue(db, "reply", "-l", "needs-reply");
      const urgent = await createIssue(db, "urgent", "-p", "0");

      const orch = new BeadsStore({ beadsDir: db.beadsDir, session: "orch" });
      const list = await orch.listUnassignedOpen!();
      const ids = list.map((t) => t.id).sort();
      assert(ids.includes(epic) && ids.includes(child) && ids.includes(reply), ids.join());
      assert(!ids.includes(held), "an assigned task is not unassigned");
      assert(!ids.includes(gate) || list.find((t) => t.id === gate)!.type === "gate");
      const c = list.find((t) => t.id === child)!;
      assertEquals([c.type, c.labels, c.holder, c.assignee], ["task", ["model:opus"], "none", ""]);
      assertEquals(c.chain.map((a) => [a.id, a.type, a.holder]), [[epic, "epic", "none"]]);
      assertEquals(list.find((t) => t.id === reply)!.labels, ["needs-reply"]);
      // the priority comes through, P0 included (the default is bd's P2)
      assertEquals([list.find((t) => t.id === urgent)!.priority, c.priority], [0, 2]);

      // a held EPIC shows as held by a worker in its child's chain
      await bd(db, "update", epic, "-s", "hooked", "-a", "w-9");
      const got = await orch.getDispatchTask!(child);
      assertEquals(got?.chain.map((a) => [a.holder, a.assignee, a.status]), [[
        "worker",
        "w-9",
        "Hooked",
      ]]);
      assertEquals(await orch.getDispatchTask!("t-nope"), null);

      // dependents: a task that another is blocked by lists it, with the dependency type
      await bd(db, "dep", "add", reply, held);
      assertEquals(
        (await orch.getDependents!(held))?.map((d) => [d.id, d.type]),
        [[reply, "blocks"]],
      );
      assertEquals(await orch.getDependents!(reply), []);
      assertEquals(await orch.getDependents!("t-nope"), null);

      // handoff: Orch hands an unassigned open task to the acting session, hooked, not started
      const w = new BeadsStore({ beadsDir: db.beadsDir, session: "w-1" });
      const ok = await w.apply(child, { name: "handoff", params: { actor: "Orch", to: "AgentA" } });
      assert(ok.ok, JSON.stringify(ok));
      if (ok.ok) {
        assertEquals([ok.view.state.status, ok.view.state.assignee, ok.view.state.started], [
          "Hooked",
          "AgentA",
          false,
        ]);
      }
      const after = await w.getDispatchTask!(child);
      assertEquals([after?.status, after?.assignee, after?.holder], ["Hooked", "w-1", "worker"]);
      // again: not open any more
      const again = await w.apply(child, {
        name: "handoff",
        params: { actor: "Orch", to: "AgentA" },
      });
      assertEquals(again.ok, false);
      // a worker cannot hand off, and the target must be the acting session
      const bad = await w.apply(reply, {
        name: "handoff",
        params: { actor: "AgentA", to: "AgentA" },
      });
      assertEquals(bad.ok, false);
      const other = await w.apply(reply, {
        name: "handoff",
        params: { actor: "Orch", to: "AgentB" },
      });
      assertEquals(other.ok, false);
      assertEquals(
        (await w.getDispatchTask!(reply))?.assignee,
        "",
        "refused writes change nothing",
      );
    } finally {
      await db.dispose();
    }
  },
});
