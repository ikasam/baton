// Regression test for the Codex finding of review 7 (round 6): an open DISPATCH must not make
// `next --as orchestrator` read the task store before RECEIVE is decided.
import { assert, assertEquals } from "./deps.ts";
import { AuditStore } from "../src/audit/audit.ts";
import { SessionRegistry } from "../src/log/sessions.ts";
import type { TaskStore } from "../src/store/port.ts";
import { tempDir } from "./scratch_db.ts";
import { FakeRuntime, FakeStore, harness, lastJson } from "./dispatch_support.ts";

Deno.test("fix42: RECEIVE is issued while a DISPATCH is open and the task store is down", async () => {
  const stateDir = await tempDir();
  try {
    const registry = new SessionRegistry(`${stateDir}/sessions.json`);
    const runtime = new FakeRuntime(registry);
    const store = new FakeStore();
    let down = false;
    // Once down, every store call rejects: any read before RECEIVE would fail `next`.
    const h = harness({
      stateDir,
      beadsDir: "/beads-fake",
      makeStore: (o) => {
        const st = store.forSession(o.session);
        return new Proxy(st, {
          get(target, prop, recv) {
            const v = Reflect.get(target, prop, recv);
            if (typeof v !== "function") return v;
            return (...a: unknown[]) =>
              down
                ? Promise.reject(new Error("bd down"))
                : (v as (...x: unknown[]) => unknown).apply(target, a);
          },
        }) as TaskStore;
      },
      runtime,
    });
    store.add({ id: "t-1" });
    const first = await h.cli("next", "--as", "orchestrator", "--session", "orch");
    assertEquals(first.code, 0, first.errs.join("\n"));
    assertEquals(lastJson(first.lines).kind, "DISPATCH");

    down = true;
    await new AuditStore(stateDir).append([{
      type: "human_turn" as const,
      key: "t1",
      session: "orch",
      at: "2026-12-01T00:00:00.000Z",
      text_hash: "h",
      source: "user" as const,
      request: null,
    }]);
    const r = await h.cli("next", "--as", "orchestrator", "--session", "orch");
    assertEquals(r.code, 0, r.errs.join("\n"));
    assertEquals(lastJson(r.lines).kind, "RECEIVE");
    assert(!r.errs.join("\n").includes("bd down"), r.errs.join("\n"));
  } finally {
    await Deno.remove(stateDir, { recursive: true });
  }
});
