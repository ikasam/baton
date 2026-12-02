// RECEIVE: which turn gets one, what each token does (no bd needed: new_request is covered by
// the store tests against a scratch DB).

import { assert, assertEquals } from "./deps.ts";
import { acceptsResult } from "../src/core/actions.ts";
import { decideOrchestrator } from "../src/core/decide.ts";
import { ActionLog } from "../src/log/actions.ts";
import { handleReceiveDone } from "../src/request/done.ts";
import {
  decideReceive,
  type HumanTurn,
  parseNewRequestFile,
  parseReceiveToken,
} from "../src/request/receive.ts";
import { tempDir } from "./scratch_db.ts";
import { readLifecycleStop } from "../src/log/lifecycle.ts";
import { SessionRegistry } from "../src/log/sessions.ts";
import { runStep } from "../src/day/steps.ts";
import { readDay } from "../src/day/state.ts";

const turn = (id: string, at: string, session = "o1"): HumanTurn => ({ id, session, at });

Deno.test("an unreferenced human turn issues RECEIVE once; a referenced one does not", () => {
  const turns = [turn("t2", "2026-01-01T00:02:00Z"), turn("t1", "2026-01-01T00:01:00Z")];
  const first = decideReceive({ session: "o1", turns, referenced: new Set() });
  assertEquals(first?.kind === "RECEIVE" && first.target, "t1"); // the earliest first
  const second = decideReceive({ session: "o1", turns, referenced: new Set(["t1"]) });
  assertEquals(second?.kind === "RECEIVE" && second.target, "t2");
  assertEquals(decideReceive({ session: "o1", turns, referenced: new Set(["t1", "t2"]) }), null);
  // another session's turn is not this session's to receive
  assertEquals(decideReceive({ session: "o2", turns, referenced: new Set() }), null);
});

Deno.test("orchestrator: RECEIVE before the stop, then the stop, else WAIT", () => {
  const receive = {
    session: "o1",
    turns: [turn("t1", "2026-01-01T00:01:00Z")],
    referenced: new Set<string>(),
  };
  assertEquals(decideOrchestrator({ receive }).kind, "RECEIVE");
  // an unreferenced turn is received even while away/day_end is active
  assertEquals(decideOrchestrator({ receive, lifecycleStop: "away" }).kind, "RECEIVE");
  const stop = decideOrchestrator({
    receive: { ...receive, referenced: new Set(["t1"]) },
    lifecycleStop: "away",
  });
  assertEquals(stop.kind === "STOP" && stop.reason, "away");
  assertEquals(
    decideOrchestrator({ receive: { ...receive, referenced: new Set(["t1"]) } }).kind,
    "WAIT",
  );
});

Deno.test("RECEIVE result tokens: the closed set, with answer:<gate> and comment:<task>", () => {
  const a = decideReceive({
    session: "o1",
    turns: [turn("t1", "2026-01-01T00:01:00Z")],
    referenced: new Set(),
  })!;
  const table: [string, boolean][] = [
    ["new_request", true],
    ["away", true],
    ["return", true],
    ["day_end", true],
    ["other", true],
    ["answer:g1", true],
    ["comment:t-9", true],
    ["answer:", false],
    ["comment:", false],
    ["done", false],
    ["blocked:x", false],
    ["", false],
  ];
  for (const [r, ok] of table) assertEquals(acceptsResult(a, r), ok, r);
  assertEquals(parseReceiveToken("answer:g1"), { kind: "answer", gate: "g1" });
  assertEquals(parseReceiveToken("comment:t-9"), { kind: "comment", task: "t-9" });
  assertEquals(parseReceiveToken("nope"), undefined);
});

Deno.test("new_request file: criteria and a parseable due are required", () => {
  const bad = [
    "not json",
    "[]",
    "{}",
    JSON.stringify({ criteria: "  ", due: "2026-01-01T00:00:00Z" }),
    JSON.stringify({ criteria: "c", due: "tomorrow-ish" }),
    JSON.stringify({ criteria: "c" }),
    JSON.stringify({ criteria: "c", due: "2026-01-01T00:00:00Z", title: 5 }),
  ];
  for (const t of bad) assertEquals(parseNewRequestFile(t).ok, false, t);
  const ok = parseNewRequestFile(
    JSON.stringify({ criteria: "ship it\nmore", due: "2026-01-01T00:00:00Z" }),
  );
  assert(ok.ok && ok.value.title === "ship it");
});

async function setup() {
  const dir = await tempDir();
  let n = 0;
  const log = new ActionLog(`${dir}/actions.jsonl`, () => new Date(Date.UTC(2026, 0, 1, 0, n++)));
  const issue = async (id: string) => {
    await log.issue({
      id,
      role: "orchestrator",
      session: "o1",
      kind: "RECEIVE",
      detail: "t1",
      commands: [],
      accepts: [],
      input: {},
      refs: ["t1"],
    });
    return (await log.actions()).get(id)!;
  };
  const deps = {
    log,
    stateDir: dir,
    requestStore: () => {
      throw new Error("no store expected");
    },
    readFile: (p: string) => Deno.readTextFile(p),
  };
  return { dir, log, issue, deps };
}

// CHANGED in child 7 (PR A), on purpose: RECEIVE `away` / `day_end` no longer write the record, they
// BEGIN the day machine (the E1 step writes it); `return` is refused while a shutdown is at E1-E4
// and otherwise keeps its record effect (the return machine is PR B).
const refused = (r: Awaited<ReturnType<typeof handleReceiveDone>>) =>
  r.ok && r.messages[0].includes("refused");

Deno.test("away / day_end begin the day machine, return releases only away", async () => {
  const { dir, issue, deps, log } = await setup();
  try {
    const registry = new SessionRegistry(`${dir}/sessions.json`);
    const steps = {
      stateDir: dir,
      log,
      clock: () => new Date(),
      newId: () => "x",
      registry,
      runtime: undefined,
      audit: () => Promise.resolve({}),
      listTimed: () => Promise.resolve({ wakeDue: [], overdue: [] }),
    };
    const step = async (
      s: "e1" | "e2" | "e3" | "e4" | "e5" | "e6" | "e7" | "e8" | "s2" | "s3" | "s4" | "s5" | "s6",
    ) => {
      const out = await runStep(steps, s, { session: "o1" });
      assert(out.ok, `${s}: ${out.error}`);
    };
    const run = async (id: string, token: string) =>
      handleReceiveDone(deps, await issue(id), token, undefined);
    assertEquals((await run("a1", "away")).ok, true);
    assertEquals(await readLifecycleStop(dir), undefined); // E1 has not run: nothing is written yet
    assertEquals((await readDay(dir)).phase, "E1");
    const early = await run("a2", "return"); // refused while the shutdown is at E1-E4
    assert(refused(early), "return at E1");
    for (const s of ["e1", "e2", "e3"] as const) await step(s); // no workers: E3 completes at once
    assertEquals(await readLifecycleStop(dir), "away");
    assertEquals((await readDay(dir)).phase, "Away");
    // CHANGED in child 7 (PR B), on purpose: `return` BEGINS the return machine (it no longer
    // releases the record at once and leaves the phase at away); S2 releases the away record.
    await run("a3", "return");
    assertEquals(await readLifecycleStop(dir), "away"); // S2 has not run
    assertEquals((await readDay(dir)).phase, "S2");
    const dup = await run("a3b", "away"); // refused while the return runs
    assert(refused(dup), "away while the return runs");
    for (const s of ["s2", "s3", "s4", "s5", "s6"] as const) await step(s);
    assertEquals(await readLifecycleStop(dir), undefined);
    assertEquals((await readDay(dir)).phase, "Running");
    // `away` is allowed again after a completed return
    assertEquals((await run("a3c", "away")).ok, true);
    assertEquals((await readDay(dir)).phase, "E1");
    for (const s of ["e1", "e2", "e3"] as const) await step(s);
    assertEquals((await readDay(dir)).phase, "Away");
    await run("a4", "day_end"); // begin_day_end is legal from away
    assertEquals((await readDay(dir)).phase, "E1");
    await step("e1");
    assertEquals(await readLifecycleStop(dir), "day_end"); // E1 replaced the record
    const a5 = await run("a5", "away"); // never downgrades day_end
    assert(refused(a5), "away while day_end");
    assertEquals(await readLifecycleStop(dir), "day_end");
    for (const s of ["e2", "e3", "e5", "e6", "e7", "e8"] as const) await step(s);
    assertEquals((await readDay(dir)).phase, "Off");
    const r = await run("a6", "return");
    assert(r.ok && r.messages[0].includes("stays in force"));
    assertEquals(await readLifecycleStop(dir), "day_end");
    const classes = (await log.events()).filter((e) => e.type === "receive_class");
    assertEquals(classes.map((e) => e.type === "receive_class" && e.token), [
      "away",
      "return",
      "return",
      "away",
      "away",
      "day_end",
      "away",
      "return",
    ]);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("answer needs --answer and a gate store; comment only records the reference; other is never dropped", async () => {
  const { dir, issue, deps, log } = await setup();
  try {
    // answer:<gate> without --answer, or without a gate store, is refused and records nothing
    assertEquals(
      (await handleReceiveDone(deps, await issue("b0"), "answer:g1", undefined)).ok,
      false,
    );
    assertEquals(
      (await handleReceiveDone(deps, await issue("b0"), "answer:g1", undefined, { answer: "A" }))
        .ok,
      false,
    );
    assertEquals((await log.events()).filter((e) => e.type === "receive_ref").length, 0);
    assert((await handleReceiveDone(deps, await issue("b2"), "comment:t-7", undefined)).ok);
    const other = await handleReceiveDone(deps, await issue("b3"), "other", undefined);
    assert(other.ok && other.messages.some((m) => m.includes("ASK")));
    const ev = await log.events();
    assertEquals(
      ev.filter((e) => e.type === "receive_ref").map((e) =>
        e.type === "receive_ref" && [e.ref_kind, e.target, e.turn]
      ),
      [["comment", "t-7", "t1"]],
    );
    assertEquals(ev.filter((e) => e.type === "receive_other").length, 1);
    assertEquals(ev.filter((e) => e.type === "receive_class").length, 2);
    assertEquals(await readLifecycleStop(dir), undefined); // nothing else happened
    // --file belongs to new_request only; new_request without a file is refused, not dropped
    assertEquals((await handleReceiveDone(deps, await issue("b4"), "other", "x.json")).ok, false);
    assertEquals(
      (await handleReceiveDone(deps, await issue("b5"), "new_request", undefined)).ok,
      false,
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
