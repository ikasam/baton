// fix32: `next --as orchestrator` refreshes the audit evidence before choosing a turn; a failed
// refresh is a warning, not a crash.

import { assert, assertEquals } from "./deps.ts";
import { type AuditDeps, AuditStore } from "../src/audit/audit.ts";
import { type CliContext, run } from "../src/cli/main.ts";
import { readLifecycleStop } from "../src/log/lifecycle.ts";
import { BeadsStore } from "../src/store/beads.ts";
import { tempDir } from "./scratch_db.ts";

async function harness(runAudit: CliContext["runAudit"]) {
  const stateDir = await tempDir();
  let tick = 0;
  let ids = 0;
  const out: string[] = [];
  const err: string[] = [];
  const ctx: CliContext = {
    out: (l) => out.push(l),
    err: (l) => err.push(l),
    env: (n) => n === "HOME" ? "/nonexistent-home" : undefined,
    clock: () => new Date(Date.UTC(2030, 0, 1, 0, tick++)),
    newId: () => `a-${++ids}`,
    makeStore: (o) => new BeadsStore(o),
    runAudit,
  };
  const cli = async (...args: string[]) => {
    out.length = 0;
    err.length = 0;
    return await run([...args, "--state-dir", stateDir], ctx);
  };
  const turn = (key: string, min: number) =>
    new AuditStore(stateDir).append([{
      type: "human_turn",
      key,
      session: "o1",
      at: new Date(Date.UTC(2029, 11, 31, 0, min)).toISOString(),
      text_hash: "h",
      source: "user",
      request: null,
    }]);
  return { stateDir, out, err, cli, turn };
}

const summary = {
  newHumanTurns: 0,
  newOffTable: 0,
  matchedCommands: 0,
  unclassified: 0,
  deliveriesMatched: 0,
  missing: [],
  sessions: [],
};

Deno.test("next: a turn that arrived after the last audit is received on the first next", async () => {
  let calls = 0;
  const h = await harness(async (deps: AuditDeps) => {
    calls++;
    // the "transcript" gained a human turn since the cached audit
    await deps.store.append([{
      type: "human_turn",
      key: "late",
      session: "o1",
      at: "2029-12-31T00:00:00.000Z",
      text_hash: "h",
      source: "user",
      request: null,
    }]);
    return summary;
  });
  try {
    assertEquals(await h.cli("next", "--as", "orchestrator", "--session", "o1"), 0, h.err.join());
    assert(h.out[0].startsWith("ACTION RECEIVE late"), h.out.join("\n"));
    assertEquals(calls, 1);
  } finally {
    await Deno.remove(h.stateDir, { recursive: true });
  }
});

Deno.test("next: the refresh also runs under an away stop, so `return` is receivable", async () => {
  let appendReturn = false;
  const h = await harness(async (deps: AuditDeps) => {
    if (appendReturn) {
      appendReturn = false;
      await deps.store.append([{
        type: "human_turn",
        key: "back",
        session: "o1",
        at: "2029-12-31T01:00:00.000Z",
        text_hash: "h",
        source: "user",
        request: null,
      }]);
    }
    return summary;
  });
  try {
    await h.turn("t1", 0);
    await h.cli("next", "--as", "orchestrator", "--session", "o1");
    const id = JSON.parse(h.out.filter((l) => l.startsWith("{")).at(-1)!).id;
    assertEquals(await h.cli("done", id, "--result", "away"), 0, h.err.join());
    // CHANGED in child 7 (PR A): `away` begins the machine; E1 (then E2, E3 with no workers)
    // writes the record
    assertEquals(await readLifecycleStop(h.stateDir), undefined);
    for (const s of ["e1", "e2", "e3"]) assertEquals(await h.cli("day", s), 0, h.err.join());
    assertEquals(await readLifecycleStop(h.stateDir), "away");
    appendReturn = true;
    assertEquals(await h.cli("next", "--as", "orchestrator", "--session", "o1"), 0, h.err.join());
    assert(h.out[0].startsWith("ACTION RECEIVE back"), h.out.join("\n"));
  } finally {
    await Deno.remove(h.stateDir, { recursive: true });
  }
});

Deno.test("next: a failing refresh warns, is recorded, and falls back to the cached audit", async () => {
  const h = await harness(() => Promise.reject(new Error("transcript unreadable")));
  try {
    await h.turn("t1", 0);
    assertEquals(await h.cli("next", "--as", "orchestrator", "--session", "o1"), 0, h.err.join());
    assert(h.out[0].startsWith("ACTION RECEIVE t1"), h.out.join("\n"));
    assert(h.err.some((l) => l.includes("audit refresh failed")), h.err.join("\n"));
    const log = await Deno.readTextFile(`${h.stateDir}/actions.jsonl`);
    assert(log.includes("audit_refresh") && log.includes("transcript unreadable"));
  } finally {
    await Deno.remove(h.stateDir, { recursive: true });
  }
});
