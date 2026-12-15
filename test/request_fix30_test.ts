// fix30: RECEIVE before an active lifecycle stop (orchestrator only), `other` re-offered as a
// pending ASK marker, strict due and safe titles. No bd needed.

import { assert, assertEquals } from "./deps.ts";
import { AuditStore, type AuditSummary } from "../src/audit/audit.ts";
import { type CliContext, run } from "../src/cli/main.ts";
import { decide } from "../src/core/decide.ts";
import { ActionLog, type LogEvent } from "../src/log/actions.ts";
import { readLifecycleStop } from "../src/log/lifecycle.ts";
import { isRfc3339, safeTitle } from "../src/request/fields.ts";
import { pendingOther } from "../src/request/other.ts";
import { parseNewRequestFile } from "../src/request/receive.ts";
import { BeadsStore } from "../src/store/beads.ts";
import { tempDir } from "./scratch_db.ts";

async function harness() {
  const stateDir = await tempDir();
  let tick = 0;
  let ids = 0;
  const out: string[] = [];
  const err: string[] = [];
  const ctx: CliContext = {
    out: (l) => out.push(l),
    err: (l) => err.push(l),
    env: (n) => n === "CLAUDE_CONFIG_DIR" ? `${stateDir}/claude` : undefined,
    clock: () => new Date(Date.UTC(2030, 0, 1, 0, tick++)),
    newId: () => `a-${++ids}`,
    makeStore: (o) => new BeadsStore(o),
    runAudit: () => Promise.resolve({} as AuditSummary),
    makeTimedReader: () => () => Promise.resolve({ wakeDue: [], overdue: [] }),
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
  const next = async (role = "orchestrator", session = "o1") => {
    assertEquals(await cli("next", "--as", role, "--session", session), 0, err.join());
    return { head: out[0], id: JSON.parse(out.filter((l) => l.startsWith("{")).at(-1)!).id };
  };
  const done = async (id: string, result: string) => {
    assertEquals(await cli("done", id, "--result", result), 0, err.join());
  };
  return { stateDir, out, err, cli, turn, next, done };
}

Deno.test("away active: next still issues RECEIVE for the return turn, which releases the stop", async () => {
  const h = await harness();
  try {
    await h.turn("t1", 0);
    const a = await h.next();
    assert(a.head.startsWith("ACTION RECEIVE t1"), a.head);
    await h.done(a.id, "away");
    // CHANGED in child 7 (PR A): `away` BEGINS the machine; E1 writes the record. Until the steps
    // ran there is no stop, and the orchestrator's next is the E1 step (not the stop).
    assertEquals(await readLifecycleStop(h.stateDir), undefined);
    assert((await h.next()).head.startsWith("ACTION RUN day:e1"));
    for (const s of ["e1", "e2", "e3"]) assertEquals(await h.cli("day", s), 0, h.err.join());
    assertEquals(await readLifecycleStop(h.stateDir), "away");
    // no unreferenced turn: the stop
    assert((await h.next()).head.startsWith("ACTION STOP away"));
    // the user comes back: the turn is received before the stop
    await h.turn("t2", 10);
    const r = await h.next();
    assert(r.head.startsWith("ACTION RECEIVE t2"), r.head);
    await h.done(r.id, "return");
    // CHANGED in child 7 (PR B), on purpose: `return` begins the return machine; S2 releases the
    // away record (it was released by the RECEIVE itself before), S3-S6 follow, then running.
    assertEquals(await readLifecycleStop(h.stateDir), "away");
    assert((await h.next()).head.startsWith("ACTION RUN day:s2"));
    for (const s of ["s2", "s3", "s4", "s5", "s6"]) {
      assertEquals(
        await h.cli("day", s, "--beads-dir", "/beads"),
        0,
        `${s}: ${h.err.join()}`,
      );
    }
    assertEquals(await readLifecycleStop(h.stateDir), undefined);
    assert((await h.next()).head.startsWith("ACTION WAIT"));
  } finally {
    await Deno.remove(h.stateDir, { recursive: true });
  }
});

Deno.test("a burst of turns under a stop: one RECEIVE per turn on successive next, none dropped", async () => {
  const h = await harness();
  try {
    await h.turn("t0", 0);
    await h.done((await h.next()).id, "day_end");
    // CHANGED in child 7 (PR A): E1 writes the record (a begin only moved the machine to E1)
    assertEquals(await h.cli("day", "e1"), 0, h.err.join());
    assertEquals(await readLifecycleStop(h.stateDir), "day_end");
    for (const [k, m] of [["b1", 1], ["b2", 2], ["b3", 3]] as const) await h.turn(k, m);
    const seen: string[] = [];
    for (let i = 0; i < 3; i++) {
      const n = await h.next();
      seen.push(n.head.replace("ACTION ", ""));
      // an open RECEIVE is re-printed even under the stop, not replaced by STOP
      assertEquals((await h.next()).id, n.id);
      await h.done(n.id, "comment:x");
    }
    assertEquals(seen, ["RECEIVE b1", "RECEIVE b2", "RECEIVE b3"]);
    assertEquals(await readLifecycleStop(h.stateDir), "day_end"); // return never came
    // the rest of the day end runs (the orchestrator gets E2-E8 under its own record), then the stop
    assert((await h.next()).head.startsWith("ACTION RUN day:e2"));
    for (const s of ["e2", "e3", "e5", "e6", "e7", "e8"]) {
      assertEquals(await h.cli("day", s), 0, `${s}: ${h.err.join()}`);
    }
    assert((await h.next()).head.startsWith("ACTION STOP day_end"));
  } finally {
    await Deno.remove(h.stateDir, { recursive: true });
  }
});

Deno.test("worker order is unchanged: a stop is first and no RECEIVE exists for workers", () => {
  const stop = decide("worker", { session: "w1", tasks: [], lifecycleStop: "away" });
  assertEquals(stop.kind, "STOP");
});

Deno.test("other: an ASK is issued (no marker), re-printed while open, and closed once the turn is handled", async () => {
  const h = await harness();
  try {
    await h.turn("t1", 0);
    const a = await h.next();
    await h.done(a.id, "other");
    // a precedent miss: the ASK itself, the same one again while open, never the old marker
    const n = await h.next();
    assert(n.head.startsWith("ACTION ASK t1"), n.head);
    assert(!h.out.some((l) => l.startsWith("PENDING ASK")), h.out.join("\n"));
    assertEquals((await h.next()).id, n.id);
    // a hand-written handled record still resolves the turn; the open ASK is then superseded
    assertEquals(await h.cli("other-handled", "t1", "--session", "o1"), 0, h.err.join());
    const w = await h.next();
    assert(w.head.startsWith("ACTION WAIT"), w.head);
    assertEquals(
      (await new ActionLog(`${h.stateDir}/actions.jsonl`, () => new Date()).actions()).get(n.id)
        ?.result,
      "superseded",
    );
    // handled twice / unknown turn is refused
    assertEquals(await h.cli("other-handled", "t1", "--session", "o1"), 1);
  } finally {
    await Deno.remove(h.stateDir, { recursive: true });
  }
});

Deno.test("RECEIVE text names `baton other-handled <turn> --session <name>` for a turn already handled (bt-rcq.53)", async () => {
  const h = await harness();
  try {
    await h.turn("t1", 0);
    const a = await h.next();
    assert(a.head.startsWith("ACTION RECEIVE t1"), a.head);
    const line = h.out.find((l) => l.includes("other-handled"));
    assert(line !== undefined, h.out.join("\n"));
    assert(line.includes("baton other-handled t1 --session o1"), line);
    // the printed command carries the resolved state dir, so it runs as shown (no helper appends it)
    assert(line.includes(`--state-dir '${h.stateDir}'`), line);
    // the steps it names work as written: report `other`, mark the turn handled; no ASK follows
    await h.done(a.id, "other");
    assertEquals(await h.cli("other-handled", "t1", "--session", "o1"), 0, h.err.join());
    const w = await h.next();
    assert(w.head.startsWith("ACTION WAIT"), w.head);
  } finally {
    await Deno.remove(h.stateDir, { recursive: true });
  }
});

Deno.test("pendingOther: a later answer/comment reference or a handled event resolves it", () => {
  const other = (turn: string, action: string): LogEvent => ({
    type: "receive_other",
    action,
    session: "o1",
    turn,
    at: "2030-01-01T00:00:00Z",
  });
  const ref = (turn: string, action: string): LogEvent => ({
    type: "receive_ref",
    action,
    session: "o1",
    turn,
    ref_kind: "answer",
    target: "g",
    at: "2030-01-01T00:01:00Z",
  });
  assertEquals(pendingOther([other("t1", "a1"), other("t2", "a2")]).map((p) => p.turn), [
    "t1",
    "t2",
  ]);
  assertEquals(pendingOther([other("t1", "a1"), ref("t1", "a1")]).length, 1); // same action: no
  assertEquals(pendingOther([other("t1", "a1"), ref("t1", "a9")]).length, 0);
  const handled: LogEvent = {
    type: "exec",
    id: null,
    session: "o1",
    command: "receive_other_handled t1",
    ok: true,
    at: "2030-01-01T00:02:00Z",
  };
  assertEquals(pendingOther([other("t1", "a1"), handled]).length, 0);
});

Deno.test("due must be RFC 3339 with an explicit zone; titles never start with `-`", () => {
  for (
    const ok of [
      "2030-01-01T00:00:00Z",
      "2030-01-01T09:00:00+09:00",
      "2030-01-01T00:00:00.123-05:30",
    ]
  ) assert(isRfc3339(ok), ok);
  for (
    const bad of [
      "2030-01-01",
      "2030-01-01T00:00",
      "2030-01-01T00:00:00",
      "2030-01-01 00:00:00Z",
      "2026",
      "Dec 5",
      "2030-02-30T00:00:00Z",
      "2030-01-01T24:00:00Z",
      "2030-01-01T00:00:00+0900",
    ]
  ) assert(!isRfc3339(bad), bad);
  const p = parseNewRequestFile(
    JSON.stringify({ criteria: "- tests pass\n- docs", due: "2030-01-01T00:00:00Z" }),
  );
  assert(p.ok && p.value.title === "tests pass", JSON.stringify(p));
  assertEquals(
    parseNewRequestFile(JSON.stringify({ criteria: "c", due: "2030-01-01" })).ok,
    false,
  );
  assertEquals(
    parseNewRequestFile(JSON.stringify({ criteria: "c", due: "2030-01-01T00:00:00" })).ok,
    false,
  );
  assertEquals(safeTitle("---"), "request");
  assertEquals(safeTitle("  - x"), "x");
});
