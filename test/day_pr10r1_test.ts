// Regression tests of the first review of PR #10: E3 stops only on a latest read of `idle`, the
// begin intent is persisted before day.json, and a transient begin failure leaves the RECEIVE open.

import { assert, assertEquals } from "./deps.ts";
import { type D, daySetup } from "./day_support.ts";
import { beginDay, runStep, type StepOutcome } from "../src/day/steps.ts";
import { handleReceiveDone } from "../src/request/done.ts";
import { acquireDirLock } from "../src/log/lock.ts";

const who = { session: "o1" };
const step = (d: D, s: "e1" | "e2" | "e3") => runStep(d.deps(), s, who, {});
const okStep = (o: StepOutcome, why: string) =>
  assert(o.ok, `${why}: ${o.error ?? o.lines.join()}`);

// ---- (1) E3 stops only on the latest read of idle ------------------------------------------

/** A day end at E3 with an idle worker whose STOP is issued; reads are counted from here. */
async function toE3(d: D) {
  await d.addWorker("w1", "idle");
  await d.receive("day_end", "turn-day_end", 1);
  okStep(await step(d, "e1"), "e1");
  okStep(await step(d, "e2"), "e2");
  await d.workerNext("w1");
}

/** The state of w1 is `idle` for the first two reads of a pass (eligibility), then `later`. */
function laterState(d: D, later: () => string | Promise<string>) {
  let reads = 0;
  d.runtime.state = async (h: string) => {
    if (++reads <= 2) return d.runtime.states.get(h) ?? "absent";
    return await later() as never;
  };
}

for (const later of ["working", "dialog"]) {
  Deno.test(`E3: a worker that became ${later} after the eligibility read is not stopped`, async () => {
    const d = await daySetup();
    try {
      await toE3(d);
      laterState(d, () => later);
      okStep(await step(d, "e3"), "e3");
      assertEquals(d.runtime.stopCalls, []);
      assertEquals((await d.day()).phase, "E3");
      assertEquals(await d.sessionState("w1"), "working");
    } finally {
      await d.cleanup();
    }
  });
}

Deno.test("E3: a worker whose state cannot be read at the stop is not stopped; the next pass stops it once", async () => {
  const d = await daySetup();
  try {
    await toE3(d);
    laterState(d, () => {
      throw new Error("adapter unreachable");
    });
    okStep(await step(d, "e3"), "e3");
    assertEquals(d.runtime.stopCalls, []);
    // readable again (idle): the next pass stops it, exactly once
    d.runtime.state = (h: string) => Promise.resolve(d.runtime.states.get(h) ?? "absent");
    okStep(await step(d, "e3"), "e3 again");
    assertEquals(d.runtime.stopCalls, ["h-w1"]);
    okStep(await step(d, "e3"), "e3 third");
    assertEquals(d.runtime.stopCalls, ["h-w1"]);
  } finally {
    await d.cleanup();
  }
});

Deno.test("E3: a failed stop is retried only while the latest read is still idle", async () => {
  const d = await daySetup();
  try {
    await toE3(d);
    let reads = 0;
    d.runtime.state = (h: string) =>
      Promise.resolve(++reads <= 3 ? d.runtime.states.get(h) ?? "absent" : "working");
    d.runtime.stop = (h: string) => {
      d.runtime.stopCalls.push(h);
      return Promise.reject(new Error("pane busy"));
    };
    await step(d, "e3");
    // the first attempt failed while idle; the retry read `working` and did not stop again
    assertEquals(d.runtime.stopCalls, ["h-w1"]);
  } finally {
    await d.cleanup();
  }
});

// ---- (2) the begin intent precedes day.json ------------------------------------------------

async function receiveAction(d: D) {
  await d.log.issue({
    id: "r1",
    role: "orchestrator",
    session: "o1",
    kind: "RECEIVE",
    detail: "t1",
    commands: [],
    accepts: [],
    input: {},
    refs: ["t1"],
  });
  return (await d.log.actions()).get("r1")!;
}

const rdOf = (d: D, over: Record<string, unknown> = {}) => ({
  log: d.log,
  stateDir: d.stateDir,
  requestStore: () => {
    throw new Error("no store expected");
  },
  readFile: (p: string) => Deno.readTextFile(p),
  newUuid: () => "rec-new",
  ...over,
});

const conflicting: [string, { criteria?: string; due?: string }][] = [
  ["away", {}],
  ["other", {}],
  ["new_request", { criteria: "c", due: "2026-12-03T00:00:00Z" }],
];

Deno.test("done: the begin intent was written, day.json was not: another token is refused, the same token reuses the record", async () => {
  const d = await daySetup();
  try {
    const a = await receiveAction(d);
    await d.log.exec({ id: "r1", session: "o1", command: "day begin day_end rec-old", ok: true });
    assertEquals((await d.day()).phase, "Running");
    for (const [tok, inline] of conflicting) {
      const bad = await handleReceiveDone(rdOf(d), a, tok, undefined, inline);
      assert(!bad.ok && bad.error.includes("already began `day_end`"), JSON.stringify(bad));
    }
    assertEquals((await d.execs("receive")).length, 0);
    assertEquals((await d.day()).phase, "Running");
    const same = await handleReceiveDone(rdOf(d), a, "day_end", undefined);
    assert(same.ok, JSON.stringify(same));
    const day = await d.day();
    assertEquals([day.phase, day.record], ["E1", "rec-old"]);
    assertEquals((await d.execs("day begin")).length, 1);
    assertEquals((await d.execs("lifecycle day_end")).length, 1);
  } finally {
    await d.cleanup();
  }
});

Deno.test("done: day.json was written, the lifecycle exec was not: another token is refused, the same token writes only the missing record", async () => {
  const d = await daySetup();
  try {
    const a = await receiveAction(d);
    const begun = await beginDay(
      { stateDir: d.stateDir, log: d.log, newUuid: () => "rec-1" },
      "day_end",
      {
        actionId: "r1",
        session: "o1",
      },
    );
    assert(begun.ok);
    // the intent precedes day.json in the log
    assertEquals((await d.execs("day begin")).map((e) => e.type === "exec" && e.command), [
      "day begin day_end rec-1",
    ]);
    assertEquals((await d.execs("lifecycle")).length, 0);
    for (const [tok, inline] of conflicting) {
      const bad = await handleReceiveDone(rdOf(d), a, tok, undefined, inline);
      assert(!bad.ok && bad.error.includes("already began `day_end`"), JSON.stringify(bad));
    }
    const same = await handleReceiveDone(rdOf(d), a, "day_end", undefined);
    assert(same.ok, JSON.stringify(same));
    assertEquals((await d.day()).record, "rec-1");
    assertEquals((await d.execs("day begin")).length, 1);
    assertEquals((await d.execs("lifecycle day_end")).length, 1);
  } finally {
    await d.cleanup();
  }
});

Deno.test("beginDay: the intent exec is written before day.json changes", async () => {
  const d = await daySetup();
  try {
    // a log whose exec records what day.json said at that moment
    let seen: string | undefined;
    const log = d.log;
    const orig = log.exec.bind(log);
    log.exec = async (e: Parameters<typeof orig>[0]) => {
      if (e.command.startsWith("day begin ")) seen = (await d.day()).phase;
      return await orig(e);
    };
    const begun = await beginDay({ stateDir: d.stateDir, log }, "away", {
      actionId: "r9",
      session: "o1",
    });
    assert(begun.ok);
    assertEquals(seen, "Running");
    assertEquals((await d.day()).phase, "E1");
  } finally {
    await d.cleanup();
  }
});

// ---- (3) a transient begin failure leaves the RECEIVE open ---------------------------------

Deno.test("done: the gate lock times out: done fails, nothing is recorded, the RECEIVE stays open; a retry begins once", async () => {
  const d = await daySetup();
  try {
    const a = await receiveAction(d);
    const dir = `${d.stateDir}/locks/gate.lock`;
    const held = await acquireDirLock({ dir, what: "the gate lock", pollMs: 2, polls: 2000 });
    const lock = () => acquireDirLock({ dir, what: "the gate lock", pollMs: 2, polls: 5 });
    const bad = await handleReceiveDone(rdOf(d, { lock }), a, "day_end", undefined);
    assert(!bad.ok && bad.error.includes("retry"), JSON.stringify(bad));
    assertEquals((await d.day()).phase, "Running");
    assertEquals((await d.execs("lifecycle")).length, 0);
    assertEquals((await d.execs("day begin")).length, 0);
    assertEquals((await d.events()).filter((e) => e.type === "receive_class").length, 0);
    assertEquals((await d.log.actions()).get("r1")!.done_at, undefined);
    await held();
    const ok = await handleReceiveDone(rdOf(d, { lock }), a, "day_end", undefined);
    assert(ok.ok, JSON.stringify(ok));
    assertEquals((await d.day()).phase, "E1");
    assertEquals((await d.execs("day begin")).length, 1);
    assertEquals((await d.execs("lifecycle day_end")).length, 1);
  } finally {
    await d.cleanup();
  }
});

Deno.test("done: a machine-phase refusal stays handled and visible (away while day_end)", async () => {
  const d = await daySetup();
  try {
    await d.receive("day_end", "turn-day_end", 1);
    const a = await receiveAction(d);
    const out = await handleReceiveDone(rdOf(d), a, "away", undefined);
    assert(out.ok && out.messages[0].includes("refused"), JSON.stringify(out));
    assertEquals((await d.execs("lifecycle away")).length, 1);
  } finally {
    await d.cleanup();
  }
});
