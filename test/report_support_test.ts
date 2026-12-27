// R11 (3): what counts as one support action of the orchestrator, what is folded, what is only
// listed, and when the verdict is unknown.

import { assert, assertEquals } from "@std/assert";
import { type CliContext, run } from "../src/cli/main.ts";
import { decideDispatch } from "../src/dispatch/decide.ts";
import { DEFAULT_DISPATCH_POLICY, type DispatchTask } from "../src/dispatch/types.ts";
import { epicBudget } from "../src/dispatch/view.ts";
import type { LogEvent } from "../src/log/actions.ts";
import { computeSupport, type SupportInput } from "../src/report/support.ts";

const at = (min: number) => new Date(Date.UTC(2030, 0, 1, 0, min)).toISOString();

// ---- L1 ---------------------------------------------------------------------------------------

const issued = (
  id: string,
  kind: "DISPATCH" | "PLAN",
  task: string,
  epic: string | null,
  min: number,
): LogEvent => ({
  type: "issued",
  id,
  role: kind === "PLAN" ? "worker" : "orchestrator",
  session: kind === "PLAN" ? "w-1" : "o1",
  kind,
  task,
  commands: [],
  accepts: [],
  input: { epic },
  issued_at: at(min),
});
const exec = (
  task: string,
  to: string,
  epic: string,
  min: number,
  id: string | null,
): LogEvent => ({
  type: "exec",
  id,
  session: to,
  command: `dispatch ${task} --to ${to}`,
  ok: true,
  detail: `epic=${epic}`,
  at: at(min),
});
/** A DISPATCH that ran. */
const dispatch = (task: string, to: string, epic: string, min: number): LogEvent[] => [
  issued(`a-${task}-${min}`, "DISPATCH", task, epic, min),
  exec(task, to, epic, min, `a-${task}-${min}`),
];
const notify = (to: string, decision: string, min: number): LogEvent => ({
  type: "delivery",
  id: `n-${min}`,
  session: to,
  channel: "notify",
  text_hash: "h",
  delivered_at: at(min),
  decision,
});

// ---- beads events -----------------------------------------------------------------------------

interface Row {
  op: string;
  task: string;
  min: number;
  actor?: string;
  assignee?: string;
  status?: string;
  type?: string;
  comment?: string;
  parent?: string;
}
const ndjson = (rows: Row[]) =>
  rows.map((r, i) =>
    JSON.stringify({
      seq: i + 1,
      ts: at(r.min),
      op: r.op,
      issue_id: r.task,
      actor: r.actor,
      issue: r.op === "delete" ? null : {
        assignee: r.assignee,
        status: r.status ?? "open",
        issue_type: r.type ?? (r.task.startsWith("E") ? "epic" : "task"),
      },
      ...(r.comment !== undefined ? { comment: { text: r.comment } } : {}),
      ...(r.parent !== undefined ? { dep: { kind: "parent-child", target: r.parent } } : {}),
    })
  ).join("\n") + "\n";

const create = (task: string, parent: string | undefined, min: number, actor: string): Row[] => [
  { op: "create", task, min, actor },
  ...(parent ? [{ op: "dep_add", task, min, actor, parent }] : []),
];
const state = (
  task: string,
  min: number,
  assignee: string,
  status: string,
  actor = assignee,
): Row => ({ op: "update", task, min, actor, assignee, status });
const comment = (
  task: string,
  min: number,
  actor: string | undefined,
  assignee: string,
  text = "please go on",
  status = "in_progress",
): Row => ({ op: "comment", task, min, actor, assignee, status, comment: text });

// ---- a held EPIC: E with E.1 dispatched to w-1 ------------------------------------------------

/** Created by the orchestrator, dispatched at minute 10, started at 12. */
const base: Row[] = [
  ...create("E", undefined, 1, "orchestrator"),
  ...create("E.1", "E", 2, "orchestrator"),
  state("E", 11, "w-1", "hooked"),
  state("E", 12, "w-1", "in_progress"),
];
/** An action issued to a worker: what makes its session a known worker. */
const session = (id: string): LogEvent => ({
  type: "issued",
  id: `s-${id}`,
  role: "worker",
  session: id,
  kind: "WAIT",
  commands: [],
  accepts: [],
  input: { tasks: [] },
  issued_at: at(0),
});
const first = [...dispatch("E", "w-1", "E", 10), session("w-1"), session("w-2")];

const count = (rows: Row[], events: LogEvent[] = first, over: Partial<SupportInput> = {}) =>
  computeSupport({ events, beadsEvents: ndjson(rows), ...over });
const kinds = (r: ReturnType<typeof computeSupport>, epic = "E") =>
  r.epics[epic].units.map((u) => u.kind);

Deno.test("support: the first dispatch is one, with the creations before it folded in", () => {
  const r = count(base);
  assertEquals(kinds(r), ["dispatch"]);
  assertEquals(r.epics.E.units[0].sources, ["L1:a-E-10", "beads:1", "beads:2", "beads:3"]);
  assertEquals([r.value, r.epics.E.value, r.unattributed], ["unknown", "unknown", []]);
});

Deno.test("support: in the dispatch's own second the event order tells before from after", () => {
  // beads times are whole seconds; L1 times are not
  const late = "2030-01-01T00:10:00.900Z";
  const events = first.map((e): LogEvent =>
    e.type === "issued" && e.id === "a-E-10"
      ? { ...e, issued_at: late }
      : e.type === "exec"
      ? { ...e, at: late }
      : e
  );
  const r = count([
    ...create("E", undefined, 1, "orchestrator"),
    ...create("E.1", "E", 10, "orchestrator"),
    state("E", 10, "w-1", "hooked"),
    ...create("E.2", "E", 10, "orchestrator"),
    state("E", 12, "w-1", "in_progress"),
  ], events);
  // E.1 was written before the hand-off and folds in; E.2 after it and counts (units are listed
  // by time, and a whole-second create sorts before the dispatch of the same second)
  assertEquals(kinds(r), ["creation", "dispatch"]);
  assertEquals(r.epics.E.units.map((u) => u.task), ["E.2", "E"]);
});

Deno.test("support: a reassignment counted as a change of worker is not listed as unattributed", () => {
  const r = count([...base, state("E", 30, "w-2", "in_progress", "orchestrator")]);
  assertEquals(kinds(r), ["dispatch", "worker_change"]);
  assertEquals(r.epics.E.units[1].sources, ["beads:6"]);
  assertEquals([r.unattributed, r.epics.E.unattributed], [[], 0]);
});

Deno.test("support: a held EPIC moved under another keeps its records and declaration", () => {
  const rows: Row[] = [
    ...base,
    // made by a worker, so E1 has no counted unit of its own
    ...create("E1", undefined, 20, "w-1"),
    comment("E1", 21, "someone", "", "a note", "open"),
    { op: "dep_add", task: "E1", min: 30, actor: "orchestrator", parent: "E" },
  ];
  const events = [...first, issued("p", "PLAN", "E1", "E1", 20)];
  const declared = (e: number, e1: number) =>
    count(rows, events, { declared: new Map([["E", e], ["E1", e1]]) });
  const over = declared(0, 4);
  // the comment stays listed under E1 (the move itself is listed under E)
  assertEquals(over.unattributed.map((u) => u.epic), ["E1", "E"]);
  assertEquals([over.value, over.epics.E1.value], ["fail", "fail"]);
  // a declaration that no counted EPIC takes is support left out: never a pass
  const lost = count(base, first, { declared: new Map([["E", 0], ["E9", 1]]) });
  assertEquals([lost.value, lost.epics.E.value, lost.ignoredDeclarations], [
    "unknown",
    "pass",
    ["E9"],
  ]);
  const none = count(base, first, { declared: new Map([["E", 0], ["E9", 0]]) });
  assertEquals(none.value, "pass");
});

Deno.test("support: a later dispatch does not take in a change the new worker already acted on", () => {
  const rows: Row[] = [
    ...base,
    state("E", 20, "w-2", "hooked", "orchestrator"),
    state("E", 21, "w-2", "in_progress"),
    state("E", 23, "", "open", "orchestrator"),
    state("E", 25, "w-2", "hooked", "orchestrator"),
    state("E", 26, "w-2", "in_progress"),
    comment("E", 30, "orchestrator", "w-2"),
  ];
  const r = count(rows, [...first, ...dispatch("E", "w-2", "E", 25)]);
  assertEquals(kinds(r), ["dispatch", "worker_change", "dispatch", "words"]);
  assertEquals(r.value, "fail");
});

Deno.test("support: a creation moved out in its own second still counts where it first was", () => {
  const rows: Row[] = [
    ...base,
    ...create("t9", "E", 20, "orchestrator"),
    { op: "dep_remove", task: "t9", min: 20, actor: "orchestrator", parent: "E" },
  ];
  const r = count(rows);
  assertEquals(kinds(r), ["dispatch", "creation"]);
  assertEquals(r.epics.E.recorded, 2);
});

Deno.test("support: a later handoff's start does not take in words of a dispatch never started", () => {
  const rows: Row[] = [
    ...create("E", undefined, 1, "orchestrator"),
    state("E", 11, "w-1", "hooked"),
    comment("E", 15, "orchestrator", "w-1", "start please", "hooked"),
    state("E", 18, "", "open", "orchestrator"),
    state("E", 20, "w-2", "hooked"),
    state("E", 21, "w-2", "in_progress"),
    state("E", 29, "", "open", "orchestrator"),
    state("E", 30, "w-1", "hooked"),
    state("E", 31, "w-1", "in_progress"),
  ];
  const events = [
    ...dispatch("E", "w-1", "E", 10),
    ...dispatch("E", "w-2", "E", 20),
    ...dispatch("E", "w-1", "E", 30),
  ];
  const r = count(rows, events);
  assertEquals(kinds(r), ["dispatch", "words", "dispatch", "dispatch"]);
  assertEquals(r.value, "fail");
});

Deno.test("support: a parent removed in the second of a dispatch is unknown, never a pass", () => {
  const rows: Row[] = [
    ...base,
    ...create("E2", "E", 20, "w-1"),
    { op: "dep_remove", task: "E2", min: 30, actor: "orchestrator", parent: "E" },
  ];
  const events = [...first, ...dispatch("E2", "w-2", "E2", 30)];
  const r = count(rows, events, { declared: new Map([["E", 0]]) });
  assertEquals([r.value, r.beadsEvents.complete], ["unknown", false]);
});

Deno.test("support: a parent added in the second of a dispatch is unknown, not a fail", () => {
  const rows: Row[] = [
    ...base,
    ...create("E2", undefined, 20, "w-1"),
    { op: "dep_add", task: "E2", min: 30, actor: "orchestrator", parent: "E" },
  ];
  const events = [...first, ...dispatch("E2", "w-2", "E2", 30)];
  // E has 1 recorded unit and 2 declared: charging the dispatch to E would make 4
  const r = count(rows, events, { declared: new Map([["E", 2]]) });
  assertEquals([r.value, r.epics.E.total, r.beadsEvents.complete], ["unknown", 3, false]);
});

Deno.test("support: a later change of type does not drop an EPIC's support", () => {
  const rows: Row[] = [...base, comment("E", 20, "orchestrator", "w-1")];
  const changed: Row = { ...state("E", 30, "w-1", "in_progress"), type: "task" };
  const r = count([...rows, changed]);
  assertEquals(kinds(r), ["dispatch", "words"]);
  assertEquals([r.value, r.beadsEvents.problems], [
    "unknown",
    ["EPIC E: issue_type or parent changed after it was held (seq 7)"],
  ]);
});

Deno.test("support: creations before the EPIC was held count one each when nothing was dispatched", () => {
  const plan = issued("p", "PLAN", "E", "E", 30);
  const r = count(base, [plan]);
  assertEquals(kinds(r), ["creation", "creation"]);
  assertEquals(r.epics.E.plan, 1);
});

Deno.test("support: a hand dispatch counts; a PLAN and a notify are listed, not counted", () => {
  const r = count(base, [
    ...first,
    exec("E.1", "w-1", "E", 20, null),
    issued("p", "PLAN", "E", "E", 21),
    notify("w-1", "RUN E.1", 22),
    notify("w-1", "ROLLOVER", 23),
  ]);
  assertEquals(kinds(r), ["dispatch", "dispatch"]);
  assertEquals([r.epics.E.plan, r.epics.E.notify, r.notifyWithoutEpic], [1, 1, 1]);
});

Deno.test("support: a creation after the hold is one with its dispatch, comments and writes", () => {
  const rows: Row[] = [
    ...base,
    ...create("E.2", "E", 30, "orchestrator"),
    comment("E.2", 31, "orchestrator", "", "what to do", "open"),
    state("E.2", 33, "w-1", "hooked", "orchestrator"),
    comment("E.2", 34, "orchestrator", "w-1", "over to you", "hooked"),
    state("E.2", 35, "w-1", "in_progress"),
  ];
  const events = [...first, ...dispatch("E.2", "w-1", "E", 32)];
  const r = count(rows, events);
  assertEquals(kinds(r), ["dispatch", "creation"]);
  assertEquals(r.epics.E.units[1].sources.length, 6);
  // a child created under the held EPIC with its parent is not a change of parent
  assertEquals(r.beadsEvents.complete, true);
  assertEquals(r.unattributed, []);
  // after the holder started, a comment is a unit of its own, and so is a later dispatch
  const later = count(
    [...rows, comment("E.2", 40, "orchestrator", "w-1")],
    [...events, ...dispatch("E.2", "w-1", "E", 50)],
  );
  assertEquals(kinds(later), ["dispatch", "creation", "words", "dispatch"]);
  assertEquals([later.epics.E.total, later.value, later.over], [4, "fail", ["E"]]);
});

Deno.test("support: a comment between a dispatch and the start is folded; without a start it counts", () => {
  const rows: Row[] = [
    ...base,
    ...create("E.2", "E", 3, "w-1"),
    state("E.2", 21, "w-1", "hooked"),
    comment("E.2", 22, "orchestrator", "w-1", "hand-over", "hooked"),
  ];
  const events = [...first, ...dispatch("E.2", "w-1", "E", 20)];
  assertEquals(kinds(count(rows, events)), ["dispatch", "dispatch", "words"]);
  const started = count([...rows, state("E.2", 23, "w-1", "in_progress")], events);
  assertEquals(kinds(started), ["dispatch", "dispatch"]);
  assert(started.epics.E.units[1].sources.includes(`beads:${rows.length}`));
});

Deno.test("support: automatic records are not words; other words of the orchestrator are", () => {
  const texts = [
    "Row disposition: {}",
    "merge_deploy: OK #1",
    "handoff by orchestrator",
    "block by orchestrator: waits",
  ];
  const auto = count([...base, ...texts.map((t) => comment("E.1", 20, "orchestrator", "w-1", t))]);
  assertEquals(kinds(auto), ["dispatch"]);
  for (const actor of ["orchestrator", "baton-rebuild", "o1"]) {
    const r = count([...base, comment("E", 20, actor, "w-1", "Merged by orchestrator: PR #1")]);
    assertEquals(kinds(r), ["dispatch", "words"], actor);
  }
  // the holder's and another worker's writes are not support
  const own = count([
    ...base,
    comment("E", 20, "w-1", "w-1"),
    comment("E", 21, "w-2", "w-1"),
    state("E.1", 5, "w-2", "open"),
  ]);
  assertEquals([kinds(own), own.unattributed], [["dispatch"], []]);
});

Deno.test("support: what cannot be told is listed as unattributed, never dropped", () => {
  const r = count([
    ...base,
    comment("E", 20, "ikasam", "w-1"),
    comment("E", 21, undefined, "w-1"),
    // a task the orchestrator did not create: no creation to fold the comment into
    ...create("E.3", "E", 3, "w-1"),
    comment("E.3", 22, "orchestrator", "", "nobody holds this", "open"),
    state("E", 23, "w-1", "blocked", "orchestrator"),
    ...create("E.9", "E", 24, "someone"),
  ]);
  assertEquals(r.unattributed.map((u) => `${u.task} ${u.actor}`).sort(), [
    "E ikasam",
    "E null",
    "E orchestrator",
    "E.3 orchestrator",
    "E.9 someone",
  ]);
  assertEquals(kinds(r), ["dispatch"]);
});

Deno.test("support: moving a task out of a held EPIC is listed", () => {
  const moved = count([
    ...base,
    ...create("E.3", "E", 3, "w-1"),
    { op: "dep_remove", task: "E.3", min: 30, actor: "orchestrator", parent: "E" },
  ]);
  assertEquals(moved.unattributed.map((u) => [u.task, u.epic]), [["E.3", "E"]]);
});

Deno.test("support: a change of worker is one, with the takeback and the successor's dispatch", () => {
  const change: Row[] = [
    ...base,
    state("E", 20, "", "open", "orchestrator"),
    state("E", 22, "w-2", "hooked"),
    state("E", 23, "w-2", "in_progress"),
  ];
  const dispatched = count(change, [...first, ...dispatch("E", "w-2", "E", 21)]);
  assertEquals(kinds(dispatched), ["dispatch", "dispatch"]);
  assertEquals(dispatched.epics.E.units[1].sources.length, 3);
  assertEquals(dispatched.unattributed, []);
  // no dispatch record: the change itself
  const bare = count(change);
  assertEquals(kinds(bare), ["dispatch", "worker_change"]);
  assertEquals(bare.unattributed, []);
});

Deno.test("support: a child EPIC counts against the topmost EPIC a worker held", () => {
  const rows: Row[] = [...base, ...create("E2", "E", 30, "w-1")];
  const events = [
    ...first,
    ...dispatch("E.1", "w-2", "E", 31),
    ...dispatch("E2.1", "w-2", "E2", 32),
    ...dispatch("E2.2", "w-3", "E2", 33),
  ];
  const more = [...rows, ...create("E2.1", "E2", 30, "w-1"), ...create("E2.2", "E2", 30, "w-1")];
  const r = count(more, events);
  assertEquals([Object.keys(r.epics), r.epics.E.total, r.value], [["E"], 4, "fail"]);
  // the dispatcher's limit uses the same key
  const chains = new Map([["E2", ["E2", "E"]]]);
  const budget = epicBudget(events, new Date(at(40)), DEFAULT_DISPATCH_POLICY, chains);
  assertEquals(budget.lifetime, { E: 4 });
  // a parent no worker held absorbs nothing
  const free = events.slice(2);
  assertEquals(epicBudget(free, new Date(at(40)), DEFAULT_DISPATCH_POLICY, chains).lifetime, {
    E: 1,
    E2: 2,
  });
});

Deno.test("support: dispatching a parent EPIC brings its child EPICs' count to the limit check", () => {
  const task: DispatchTask = {
    id: "E",
    title: "",
    type: "epic",
    status: "Open",
    holder: "none",
    assignee: "",
    labels: [],
    openBlockers: [],
    chain: [],
  };
  const d = decideDispatch({
    queue: [task],
    workers: [],
    usage: { known: false, reason: "test" },
    policy: DEFAULT_DISPATCH_POLICY,
    epicDispatches: { E2: 3 },
    epicIfDispatched: { E: { epic: "E", count: 3 } },
  });
  assert(d?.kind === "WAIT");
  assertEquals(d.source, "epic_dispatch_limit");
});

Deno.test("support: missing or partial beads events are unknown; a lower bound of 4 still fails", () => {
  const four = [10, 20, 30, 40].flatMap((m) => dispatch("E", "w-1", "E", m));
  const good = ndjson(base);
  const inputs: [string, string | null | undefined][] = [
    ["absent", undefined],
    ["unreadable", null],
    ["empty", ""],
    ["a malformed line", good + "{\n"],
    ["a missing field", good + JSON.stringify({ seq: 99 }) + "\n"],
    ["a gap", good.split("\n").slice(1).join("\n")],
    ["a dispatched task absent", ndjson(create("x", undefined, 1, "w-1"))],
  ];
  const declared = new Map([["E", 0]]);
  for (const [why, beadsEvents] of inputs) {
    const r = computeSupport({ events: first, beadsEvents, declared });
    assertEquals([r.value, r.beadsEvents.complete], ["unknown", false], why);
    assertEquals(computeSupport({ events: four, beadsEvents, declared }).value, "fail", why);
  }
  assertEquals(computeSupport({ events: first, beadsEvents: good, declared }).value, "pass");
});

Deno.test("support: the evaluator's declaration decides a held EPIC; 0 differs from none", () => {
  const none = count(base);
  assertEquals([none.value, none.epics.E.declared], ["unknown", "not declared"]);
  const zero = count(base, first, { declared: new Map([["E", 0], ["nope", 2]]) });
  // the EPIC itself passes, but support declared for an id nothing counts is not dropped
  assertEquals([zero.value, zero.epics.E.value, zero.epics.E.declared], ["unknown", "pass", 0]);
  assertEquals(zero.ignoredDeclarations, ["nope"]);
  const two = count(base, first, { declared: new Map([["E", 2]]) });
  assertEquals([two.value, two.epics.E.recorded, two.epics.E.total], ["pass", 1, 3]);
  assertEquals(count(base, first, { declared: new Map([["E", 3]]) }).value, "fail");
});

Deno.test("support: a named container EPIC counts dispatches only and is left out", () => {
  const rows: Row[] = [
    ...create("Ebin", undefined, 1, "orchestrator"),
    ...create("t", "Ebin", 2, "orchestrator"),
    comment("t", 20, "orchestrator", "w-1"),
  ];
  const events = dispatch("t", "w-1", "Ebin", 10);
  const open = count(rows, events);
  assertEquals([kinds(open, "Ebin"), open.value], [["dispatch"], "pass"]);
  const named = count(rows, events, { containerEpics: ["Ebin"] });
  assertEquals([named.epics, named.leftOut[0].count, named.value], [{}, 1, "unknown"]);
});

Deno.test("support: an export older than the last recorded write is partial", () => {
  const declared = new Map([["E", 0]]);
  // the events end at minute 12
  const writes = ["dispatch E.1 --to w-1", "close E.1", "baton task start E.1 --session w-1"];
  for (const command of [...writes, "baton task take E.1 --session w-1", "epic close E"]) {
    const late = (min: number): LogEvent => ({
      type: "exec",
      id: null,
      session: "w-1",
      command,
      ok: true,
      at: at(min),
    });
    assertEquals(count(base, [...first, late(14)], { declared }).beadsEvents.complete, false);
    assertEquals(count(base, [...first, late(13)], { declared }).beadsEvents.complete, true);
  }
});

Deno.test("support: only a worker session or the task's own assignee is left unlisted", () => {
  const r = count([
    ...base,
    ...create("E.3", "E", 3, "w-1"),
    state("E.3", 20, "ikasam", "in_progress"),
    // ikasam holds E.3, but not E: there its writes cannot be told
    comment("E", 21, "ikasam", "w-1"),
    ...create("E.4", "E", 22, "ikasam"),
    comment("E.3", 23, "ikasam", "ikasam"),
  ]);
  assertEquals(r.unattributed.map((u) => `${u.task} ${u.actor}`).sort(), [
    "E ikasam",
    "E.4 ikasam",
  ]);
});

Deno.test("support: an automatic comment is not counted but its ref is listed", () => {
  const r = count([...base, comment("E.1", 20, "orchestrator", "w-1", "merge_deploy: OK")]);
  assertEquals(kinds(r), ["dispatch"]);
  assertEquals(r.excludedAutomatic, [{ ref: `beads:${base.length + 1}`, epic: "E", task: "E.1" }]);
});

Deno.test("support: a dispatch never started does not take in comments to another holder", () => {
  const rows: Row[] = [
    ...base,
    ...create("E.2", "E", 3, "w-1"),
    comment("E.2", 21, "orchestrator", "w-2", "it is yours now", "hooked"),
    state("E.2", 500, "w-1", "in_progress"),
  ];
  const r = count(rows, [...first, ...dispatch("E.2", "w-1", "E", 20)]);
  assertEquals(kinds(r), ["dispatch", "dispatch", "words", "worker_change"]);
});

Deno.test("support: a write long after a dispatch with no start is not folded into it", () => {
  const rows = (min: number): Row[] => [
    ...base,
    ...create("E.2", "E", 3, "w-1"),
    state("E.2", min, "w-1", "blocked", "orchestrator"),
  ];
  const events = [...first, ...dispatch("E.2", "w-1", "E", 20)];
  assertEquals(count(rows(30), events).unattributed, []);
  assertEquals(count(rows(31), events).unattributed.map((u) => u.task), ["E.2"]);
});

Deno.test("support: a held id the export does not have makes it partial", () => {
  const plan = issued("p", "PLAN", "E9", "E9", 5);
  const r = count(base, [...first, plan], { declared: new Map([["E", 0]]) });
  assertEquals([r.value, r.beadsEvents.complete], ["unknown", false]);
});

Deno.test("support: a delete is a valid record and takes nothing from the count", () => {
  const rows: Row[] = [
    ...base,
    ...create("E.3", "E", 3, "w-1"),
    state("E.3", 20, "w-1", "in_progress"),
    comment("E.3", 21, "orchestrator", "w-1"),
  ];
  const gone = (task: string): Row => ({ op: "delete", task, min: 30, actor: "orchestrator" });
  for (const task of ["E.3", "E"]) {
    const r = count([...rows, gone(task)]);
    assertEquals(r.beadsEvents, { complete: true, problems: [] }, task);
    assertEquals(kinds(r), ["dispatch", "words"], task);
    // the delete itself is an orchestrator write no unit takes
    assertEquals(r.unattributed.map((u) => u.task), [task]);
  }
  // a delete is not a start: the comment before it stays a unit of its own
  const unstarted = count([
    ...base,
    ...create("E.3", "E", 3, "w-1"),
    state("E.3", 4, "w-1", "in_progress"),
    state("E.3", 20, "w-1", "hooked"),
    comment("E.3", 22, "orchestrator", "w-1", "hand-over", "hooked"),
    gone("E.3"),
  ], [...first, ...dispatch("E.3", "w-1", "E", 21)]);
  assertEquals(kinds(unstarted), ["dispatch", "dispatch", "words"]);
  // only a delete may come without the state
  const bad = ndjson(base) +
    JSON.stringify({ seq: 6, ts: at(30), op: "update", issue_id: "E", issue: null }) + "\n";
  assertEquals(computeSupport({ events: first, beadsEvents: bad }).beadsEvents.complete, false);
});

Deno.test("support: each EPIC shows its list counts and why it is unknown", () => {
  const rows = [
    ...base,
    comment("E", 20, "ikasam", "w-1"),
    comment("E", 21, "orchestrator", "w-1", "merge_deploy: OK"),
  ];
  const none = count(rows).epics.E;
  assertEquals([none.unattributed, none.excludedAutomatic], [1, 1]);
  assertEquals(
    none.unknownBecause,
    "unknown: no --unrecorded-support declaration for this held EPIC",
  );
  const partial = computeSupport({ events: first }).epics;
  assertEquals(partial.E.unknownBecause?.includes("the beads events are incomplete"), true);
  const passed = count(rows, first, { declared: new Map([["E", 0]]) }).epics.E;
  assertEquals([passed.value, passed.unknownBecause], ["pass", undefined]);
});

Deno.test("support: report takes --beads-events and --unrecorded-support and refuses bad ones", async () => {
  const dir = ".scratch/support-cli";
  await Deno.mkdir(dir, { recursive: true });
  try {
    await Deno.writeTextFile(
      `${dir}/actions.jsonl`,
      first.map((e) => JSON.stringify(e)).join("\n") + "\n",
    );
    await Deno.writeTextFile(`${dir}/beads.jsonl`, ndjson(base));
    const out: string[] = [];
    const errs: string[] = [];
    const ctx: CliContext = {
      out: (l) => out.push(l),
      err: (l) => errs.push(l),
      env: () => undefined,
      clock: () => new Date(at(60)),
      newId: () => "a-new",
      makeStore: () => {
        throw new Error("no store");
      },
    };
    const report = ["report", "--state-dir", dir, "--beads-events", `${dir}/beads.jsonl`];
    for (const bad of [["E"], ["E=-1"], ["E=1.5"], ["a b=1"], ["E=1", "E=1"]]) {
      const flags = bad.flatMap((b) => ["--unrecorded-support", b]);
      assertEquals(await run([...report, ...flags], ctx), 2, bad.join(" "));
    }
    assertEquals(await run([...report, "--unrecorded-support", "E=0"], ctx), 0, errs.join("\n"));
    const part = JSON.parse(out[0]).rows.find((r: { id: string }) => r.id === "R11")
      .evidence["3_supportActionsPerEpic"];
    assertEquals([part.value, part.epics.E.declared, part.beadsEvents.complete], ["pass", 0, true]);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
