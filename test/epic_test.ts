// Child 8 PR B: EPIC ownership. The owner's decide() (PLAN, CLOSE_EPIC), the plan file schema, PR
// states, `baton done` of a PLAN, `baton epic close`, an EPIC never closed as WORK, tick, and R11.
// No bd, no gh: the store and the PR port are fakes.

import { assert, assertEquals, assertRejects } from "./deps.ts";
import { decide, type TaskView, type WorkerView } from "../src/core/decide.ts";
import { INIT, type Status } from "../src/core/task.ts";
import {
  type EpicFacts,
  epicVerdict,
  parsePrUrl,
  prOfRef,
  type PrState,
} from "../src/epic/model.ts";
import { readPrStates } from "../src/epic/facts.ts";
import { acquireDirLock } from "../src/log/lock.ts";
import { parsePrView } from "../src/epic/pr.ts";
import { PLAN_LIMITS, validatePlan } from "../src/epic/plan.ts";
import { ineligibleReason } from "../src/dispatch/decide.ts";
import type { DispatchTask } from "../src/dispatch/types.ts";
import { epicDispatchWindow } from "../src/dispatch/view.ts";
import { ActionLog, type IssuedEvent, type LogEvent } from "../src/log/actions.ts";
import { computeReport, type ReportInput } from "../src/report/report.ts";
import { type D, daySetup } from "./day_support.ts";
import { nextAs } from "./day_start_support.ts";
import { type CliContext, run } from "../src/cli/main.ts";
import { tempDir } from "./scratch_db.ts";

// ---- decide() -------------------------------------------------------------------------------

const task = (id: string, status: Status, over: Partial<TaskView> = {}): TaskView => ({
  id,
  title: id,
  state: { ...INIT, status, assignee: "AgentA", started: status === "InProgress" },
  openBlockers: [],
  ...over,
});
const epicTask = (facts: EpicFacts | null | undefined, over: Partial<TaskView> = {}) =>
  task("E", "InProgress", { type: "epic", epic: facts, ...over });
const kid = (id: string, closed: boolean, pr?: { n: number; state?: PrState }) => ({
  id,
  closed,
  ...(pr ? { pr: { url: `https://github.com/o/r/pull/${pr.n}`, ...pr } } : {}),
});
const brief = (a: ReturnType<typeof decide>) =>
  a.kind === "PLAN" || a.kind === "CLOSE_EPIC"
    ? `${a.kind} ${a.target}`
    : a.kind === "WAIT"
    ? `WAIT ${a.source}`
    : a.kind === "ROLLOVER"
    ? `ROLLOVER ${a.reason}`
    : a.kind === "WORK"
    ? `WORK ${a.task}`
    : a.kind === "RUN"
    ? `RUN ${a.task}`
    : a.kind;

Deno.test("owner decide(): PLAN with no children, CLOSE_EPIC when computed, else the epic is only held", () => {
  const v = (tasks: TaskView[], over: Partial<WorkerView> = {}): WorkerView => ({
    session: "w1",
    tasks,
    ...over,
  });
  const cases: [string, WorkerView, string][] = [
    ["no children -> PLAN", v([epicTask({ children: [] })]), "PLAN E"],
    [
      "a begun, unfinished PLAN stays PLAN even with children",
      v([epicTask({ children: [kid("E.1", false)], planIncomplete: true })]),
      "PLAN E",
    ],
    [
      "an open child -> held, its id is the wake source",
      v([epicTask({ children: [kid("E.1", true), kid("E.2", false)] })]),
      "WAIT task:E.2",
    ],
    [
      "every child closed, none with a PR -> CLOSE_EPIC",
      v([epicTask({ children: [kid("E.1", true), kid("E.2", true)] })]),
      "CLOSE_EPIC E",
    ],
    [
      "closed children, every PR merged -> CLOSE_EPIC",
      v([epicTask({
        children: [kid("E.1", true, { n: 4, state: "merged" }), kid("E.2", true)],
      })]),
      "CLOSE_EPIC E",
    ],
    [
      "a PR still open -> WAIT pr:<n>",
      v([epicTask({ children: [kid("E.1", true, { n: 4, state: "open" })] })]),
      "WAIT pr:4",
    ],
    [
      "a PR closed without merging -> blocks, named",
      v([epicTask({ children: [kid("E.1", true, { n: 4, state: "closed_unmerged" })] })]),
      "WAIT pr_closed:4",
    ],
    [
      "a PR whose state is unknown -> never CLOSE_EPIC",
      v([epicTask({ children: [kid("E.1", true, { n: 4, state: "unknown" })] })]),
      "WAIT pr_unknown:4",
    ],
    [
      "a PR state that was not read counts as unknown",
      v([epicTask({ children: [kid("E.1", true, { n: 4 })] })]),
      "WAIT pr_unknown:4",
    ],
    ["children unreadable (null) -> held, no PLAN", v([epicTask(null)]), "WAIT epic_unreadable:E"],
    ["facts never attached -> held, no PLAN", v([epicTask(undefined)]), "WAIT epic_unreadable:E"],
    [
      "unreadable epic is never rolled over (near)",
      v([epicTask(null)], { context: "near" }),
      "WAIT epic_unreadable:E",
    ],
    [
      "PLAN is a CAN action: it beats near",
      v([epicTask({ children: [] })], { context: "near" }),
      "PLAN E",
    ],
    [
      "CLOSE_EPIC is a CAN action: it beats near",
      v([epicTask({ children: [kid("E.1", true)] })], { context: "near" }),
      "CLOSE_EPIC E",
    ],
    [
      "a held epic (open child) can still roll over with near context",
      v([epicTask({ children: [kid("E.1", false)] })], { context: "near" }),
      "ROLLOVER 2",
    ],
    [
      "a held epic is a held task: no reason 1",
      v([epicTask({ children: [kid("E.1", false)] })], { context: "far" }),
      "WAIT task:E.1",
    ],
    [
      "a stop outranks a PLAN",
      v([epicTask({ children: [] })], { lifecycleStop: "day_end" }),
      "STOP",
    ],
    [
      "a Hooked epic is started like any task",
      v([task("E", "Hooked", { type: "epic" })]),
      "RUN E",
    ],
    [
      "a task that is not an epic is still WORK (unchanged)",
      v([task("t-1", "InProgress", { type: "task" })]),
      "WORK t-1",
    ],
    ["a task of unknown type is still WORK", v([task("t-1", "InProgress")]), "WORK t-1"],
    [
      "id order decides between an epic action and WORK",
      v([epicTask({ children: [] }), task("F", "InProgress")]),
      "PLAN E",
    ],
    [
      "a held epic does not hide the other task's WORK",
      v([epicTask({ children: [kid("E.1", false)] }), task("F", "InProgress")]),
      "WORK F",
    ],
    [
      "an epic with an open blocker is not a CAN action",
      v([epicTask({ children: [] }, { openBlockers: ["x"] })]),
      "WAIT task:x",
    ],
  ];
  for (const [name, view, want] of cases) assertEquals(brief(decide("worker", view)), want, name);
  const close = decide("worker", {
    session: "w1",
    tasks: [epicTask({ children: [kid("E.1", true)] })],
  });
  assertEquals(close.commands, ["baton epic close E --session w1"]);
  assertEquals(close.accepts, ["ok", "failed"]);
  const plan = decide("worker", { session: "w1", tasks: [epicTask({ children: [] })] });
  assertEquals([plan.commands, plan.accepts], [[], ["filled"]]);
});

Deno.test("epicVerdict names the first thing that holds the epic; PR urls and `gh` answers are parsed strictly", () => {
  assertEquals(epicVerdict("E", { children: [kid("E.2", true), kid("E.1", false)] }), {
    kind: "wait",
    source: "task:E.1",
  });
  const urls: [string | undefined, number | undefined][] = [
    ["https://github.com/o/r/pull/12", 12],
    ["http://github.com/o/r/pull/12", undefined],
    ["https://github.com/o/r/pull/12/files", undefined],
    ["https://github.com/o/r/pull/0", undefined],
    ["https://github.com/o/r/issues/12", undefined],
    ["https://evil.example/https://github.com/o/r/pull/1", undefined],
    ["https://github.com/o/r/pull/12 ", undefined],
    ["gh-12", undefined],
    ["", undefined],
    [undefined, undefined],
  ];
  for (const [u, n] of urls) assertEquals(parsePrUrl(u)?.n, n, String(u));
  const view: [string, PrState][] = [
    ['{"state":"MERGED","mergedAt":"2026-12-01T00:00:00Z"}', "merged"],
    ['{"state":"OPEN","mergedAt":null}', "open"],
    ['{"state":"CLOSED","mergedAt":null}', "closed_unmerged"],
    ['{"state":"CLOSED","mergedAt":"2026-12-01T00:00:00Z"}', "merged"],
    ['{"state":"CLOSED"}', "unknown"],
    ['{"state":"DRAFT"}', "unknown"],
    ["not json", "unknown"],
    ["[]", "unknown"],
    ["null", "unknown"],
  ];
  for (const [text, want] of view) assertEquals(parsePrView(text), want, text);
});

Deno.test("dispatch: a planned child is eligible under a worker-held epic; others still are not", () => {
  const t = (over: Partial<DispatchTask>): DispatchTask => ({
    id: "E.1",
    title: "c",
    type: "task",
    status: "Open",
    holder: "none",
    assignee: "",
    labels: [],
    openBlockers: [],
    chain: [{
      id: "E",
      type: "epic",
      status: "InProgress",
      holder: "worker",
      assignee: "w1",
      labels: [],
    }],
    ...over,
  });
  assertEquals(ineligibleReason(t({})), "child of an epic held by a worker");
  assertEquals(ineligibleReason(t({ planned: true })), undefined);
  // an epic parked for the user still holds even a planned child
  const parkedUser = t({ planned: true });
  parkedUser.chain[0] = { ...parkedUser.chain[0], holder: "none", wakeHolder: "user" };
  assertEquals(ineligibleReason(parkedUser), "child of an epic parked for the user");
});

Deno.test("a PLAN is not counted against the epic; a dispatch is (the window the throttle reads)", () => {
  const now = new Date("2026-12-02T10:00:00Z");
  const ev = (command: string, detail: string | undefined, ago: number): LogEvent => ({
    type: "exec",
    id: null,
    session: "w1",
    command,
    at: new Date(now.getTime() - ago).toISOString(),
    ok: true,
    detail,
  });
  const w = epicDispatchWindow(
    [
      ev("plan E intent", "abc", 1000),
      ev("dispatch E.1 --to w-2", "epic=E", 2000),
      ev("plan E child 0 E.1", undefined, 500),
      ev("plan E done", undefined, 400),
    ],
    now,
    3_600_000,
  );
  assertEquals(w.counts, { E: 1 });
});

// ---- the plan file ----------------------------------------------------------------------------

Deno.test("plan file schema: every problem is listed; nothing outside the schema passes", () => {
  const ok = {
    children: [{ title: "a", description: "d" }, {
      title: "b",
      description: "d",
      depends_on: [0],
      labels: ["x"],
    }],
  };
  const good = validatePlan(ok);
  assertEquals(good.problems, []);
  assertEquals(good.plan?.children[1], {
    title: "b",
    description: "d",
    depends_on: [0],
    labels: ["x"],
  });
  const child = (o: Record<string, unknown>) => ({
    children: [{ title: "a", description: "d", ...o }],
  });
  const bad: [string, unknown, RegExp][] = [
    ["not an object", [], /JSON object/],
    ["no children key", {}, /"children" must be an array/],
    ["unknown top key", { ...ok, extra: 1 }, /unknown key "extra"/],
    ["empty list", { children: [] }, /1-20 entries/],
    [
      "too many",
      {
        children: Array.from({ length: PLAN_LIMITS.maxChildren + 1 }, () => ({
          title: "a",
          description: "d",
        })),
      },
      /1-20 entries/,
    ],
    ["child not an object", { children: ["x"] }, /children\[0\] must be an object/],
    ["unknown child key", child({ assignee: "w" }), /unknown key "assignee"/],
    ["empty title", child({ title: " " }), /title must be a non-empty string/],
    ["long title", child({ title: "t".repeat(201) }), /title is longer than 200/],
    ["multi-line title", child({ title: "a\nb" }), /title must be one line/],
    ["no description", child({ description: undefined }), /description must be a non-empty/],
    ["long description", child({ description: "d".repeat(4001) }), /longer than 4000/],
    ["self dependency", child({ depends_on: [0] }), /not the index of an earlier child/],
    ["negative dependency", child({ depends_on: [-1] }), /not the index of an earlier child/],
    ["non-integer dependency", child({ depends_on: [0.5] }), /not the index of an earlier child/],
    ["depends_on not an array", child({ depends_on: 0 }), /depends_on must be an array/],
    ["label with space", child({ labels: ["a b"] }), /not a plain label/],
    ["reserved label", child({ labels: ["request"] }), /"request" is reserved/],
    ["labels not an array", child({ labels: "x" }), /labels must be an array/],
    ["a secret in a label", child({ labels: ["ghp_" + "a".repeat(30)] }), /GitHub token/],
    [
      "a local path",
      child({ description: "see /" + "Users/someone/x" }),
      /local path/,
    ],
    ["a secret", child({ description: "token ghp_" + "a".repeat(30) }), /GitHub token/],
  ];
  // a rejected value is never echoed back: it may be the very secret the check is for
  const leak = "ghp_" + "b".repeat(30);
  for (const raw of [child({ labels: [leak] }), child({ labels: [leak + " x"] })]) {
    assert(!validatePlan(raw).problems.join(" | ").includes(leak), "a rejected label is echoed");
  }
  for (const [name, raw, why] of bad) {
    const r = validatePlan(raw);
    assertEquals(r.plan, undefined, name);
    assert(r.problems.some((p) => why.test(p)), `${name}: ${r.problems.join(" | ")}`);
  }
  // a forward dependency (child 0 on child 1) is refused: only earlier children, so no cycle
  const fwd = validatePlan({
    children: [{ title: "a", description: "d", depends_on: [1] }, { title: "b", description: "d" }],
  });
  assert(fwd.problems.some((p) => /not the index of an earlier child/.test(p)));
  // all problems at once, not the first
  const many = validatePlan({ children: [{ title: "", description: "" }, { title: "b" }] });
  assert(many.problems.length >= 3, many.problems.join(" | "));
  // a duplicate dependency
  const dup = validatePlan({
    children: [{ title: "a", description: "d" }, {
      title: "b",
      description: "d",
      depends_on: [0, 0],
    }],
  });
  assert(dup.problems.some((p) => /twice/.test(p)));
});

// ---- the CLI flow -----------------------------------------------------------------------------

interface World {
  d: D;
  prs: Map<string, PrState>;
  prCalls: string[];
}

async function world(): Promise<World> {
  const d = await daySetup();
  d.useClock();
  await d.addWorker("w1", "idle", "working");
  d.fake.add({ id: "E", type: "epic", status: "InProgress", holder: "worker", assignee: "w1" });
  const prs = new Map<string, PrState>();
  const prCalls: string[] = [];
  d.h.ctx.makePrPort = () => ({
    state: (url) => {
      prCalls.push(url);
      return Promise.resolve(prs.get(url) ?? "unknown");
    },
  });
  return { d, prs, prCalls };
}

const PR = (n: number) => `https://github.com/o/r/pull/${n}`;
const PLAN_3 = {
  children: [
    { title: "first", description: "do the first thing" },
    {
      title: "second",
      description: "do the second thing",
      depends_on: [0],
      labels: ["model:opus"],
    },
    { title: "third", description: "do the third thing" },
  ],
};
const writePlan = async (d: D, name: string, plan: unknown) => {
  const p = `${d.stateDir}/${name}.json`;
  await Deno.writeTextFile(p, JSON.stringify(plan));
  return p;
};
const planDone = (d: D, id: string, file: string) =>
  d.h.cli("done", id, "--result", "filled", "--file", file);
const rec = (e: LogEvent) => e as unknown as Record<string, string>;

Deno.test("next gives the owner a PLAN, which creates the children once, with their dependencies", async () => {
  const { d } = await world();
  try {
    const r = await d.workerNext("w1");
    assertEquals(r.head, "ACTION PLAN E");
    assertEquals(r.p.accepts, ["filled"]);
    assert(r.lines.join("\n").includes(`${d.stateDir}/plan-${r.p.id}.json`));
    assert(r.p.done?.includes("--result filled --file"), String(r.p.done));
    // the same action is printed again while it is open
    assert((await d.workerNext("w1")).head.includes("still open"));
    // an invalid file lists every problem and the action stays open
    const badFile = await writePlan(d, "bad", { children: [{ title: "", description: "" }] });
    const bad = await planDone(d, r.p.id, badFile);
    assertEquals(bad.code, 1);
    assert(bad.errs.join("\n").includes("title must be a non-empty string"), bad.errs.join("\n"));
    assert(bad.errs.join("\n").includes("description must be a non-empty string"));
    assertEquals(d.fake.createCalls, 0);
    // a file that is not there, and no file at all
    assertEquals((await planDone(d, r.p.id, `${d.stateDir}/none.json`)).code, 1);
    assertEquals((await d.h.cli("done", r.p.id, "--result", "filled")).code, 1);

    const file = await writePlan(d, "plan", PLAN_3);
    const ok = await planDone(d, r.p.id, file);
    assertEquals(ok.code, 0, ok.errs.join("\n"));
    assertEquals(d.fake.createCalls, 3);
    assertEquals(d.fake.blockersOf.get("E.2"), ["E.1"]);
    assertEquals(d.fake.tasks.get("E.1")?.status, "Open");
    assertEquals(d.fake.tasks.get("E.1")?.assignee, "");
    const hash = rec((await d.execs("plan E intent"))[0]).detail;
    assertEquals(d.fake.planMarks.get("E.1"), `${hash}:0`);
    assertEquals((await d.execs("plan E done")).length, 1);
    assertEquals((await d.execs("plan E child")).length, 3);
    // the same report again is "already recorded"; nothing is created twice
    assertEquals((await planDone(d, r.p.id, file)).code, 0);
    assertEquals(d.fake.createCalls, 3);
    // the first child is startable: the owner takes it (bt-rcq.42), it does not just hold the epic
    assertEquals((await d.workerNext("w1")).head, "ACTION RUN E.1");
    // the PLAN is recorded with its epic (R11(3))
    const issued = (await d.events()).find((e) =>
      e.type === "issued" && e.id === r.p.id
    ) as unknown as { input: { epic: string } };
    assertEquals(issued.input.epic, "E");
  } finally {
    await d.cleanup();
  }
});

Deno.test("PLAN: a crash after child 1 -> a rerun creates only the rest; another plan is refused naming the recorded hash", async () => {
  const { d } = await world();
  try {
    const r = await d.workerNext("w1");
    const file = await writePlan(d, "plan", PLAN_3);
    d.fake.createFailsAt = 2;
    const crashed = await planDone(d, r.p.id, file);
    assertEquals(crashed.code, 1);
    assert(
      crashed.errs.join("\n").includes("child 1 could not be created"),
      crashed.errs.join("\n"),
    );
    assertEquals(d.fake.createCalls, 2);
    assertEquals([...d.fake.parentOf.keys()], ["E.1"]);
    assertEquals((await d.execs("plan E done")).length, 0);
    const hash = rec((await d.execs("plan E intent"))[0]).detail;
    // the half-planned epic still gets a PLAN (not a WAIT for its one child)
    assertEquals(
      (await d.workerNext("w1")).head,
      "ACTION PLAN E  (still open: same action as before)",
    );
    // a different plan for the same action is refused, naming the recorded hash
    const other = await writePlan(d, "other", { children: [{ title: "x", description: "y" }] });
    const refused = await planDone(d, r.p.id, other);
    assertEquals(refused.code, 1);
    assert(refused.errs.join("\n").includes(hash), refused.errs.join("\n"));
    assertEquals(d.fake.createCalls, 2);
    // the same file finishes: only the two missing children are created
    const again = await planDone(d, r.p.id, file);
    assertEquals(again.code, 0, again.errs.join("\n"));
    assertEquals(d.fake.createCalls, 4);
    assertEquals([...d.fake.parentOf.keys()].sort(), ["E.1", "E.2", "E.3"]);
    assertEquals((await d.execs("plan E intent")).length, 1);
    assertEquals(d.fake.blockersOf.get("E.2"), ["E.1"]);
    assertEquals((await d.execs("plan E done")).length, 1);
  } finally {
    await d.cleanup();
  }
});

const EPIC_CHAIN = [{
  id: "E",
  type: "epic",
  status: "InProgress",
  holder: "worker",
  assignee: "w1",
  labels: [],
}] as DispatchTask["chain"];
/** The fake's children carry no ancestry; give them the worker-held epic's. */
const withChain = (d: Awaited<ReturnType<typeof world>>["d"]) => {
  for (const id of d.fake.parentOf.keys()) d.fake.tasks.get(id)!.chain = EPIC_CHAIN;
};

Deno.test("PLAN: a failed dependency write leaves the children ineligible (pending); a rerun releases them", async () => {
  const { d } = await world();
  try {
    const r = await d.workerNext("w1");
    const file = await writePlan(d, "plan", PLAN_3);
    d.fake.blockerFailsAt = 1;
    const out = await planDone(d, r.p.id, file);
    assertEquals(out.code, 1);
    assert(out.errs.join("\n").includes("could not be added"), out.errs.join("\n"));
    assertEquals(d.fake.createCalls, 3);
    assertEquals((await d.execs("plan E done")).length, 0);
    withChain(d);
    await d.addWorker("w2", "idle", "working");
    for (const id of ["E.1", "E.2", "E.3"]) {
      const t = d.fake.tasks.get(id)!;
      assertEquals(t.planned, undefined, id);
      assertEquals(ineligibleReason(t), "child of an epic held by a worker", id);
    }
    // the pending children still count as children: no new PLAN, and the dispatcher hands out nothing
    assertEquals(
      (await d.workerNext("w1")).head,
      "ACTION PLAN E  (still open: same action as before)",
    );
    assertEquals((await nextAs(d, "o1")).p.kind !== "DISPATCH", true);
    // the same file: nothing new is created, the dependency is added, then the children are released
    const again = await planDone(d, r.p.id, file);
    assertEquals(again.code, 0, again.errs.join("\n"));
    assertEquals(d.fake.createCalls, 3);
    assertEquals(d.fake.blockersOf.get("E.2"), ["E.1"]);
    for (const id of ["E.1", "E.2", "E.3"]) assertEquals(d.fake.tasks.get(id)!.planned, true, id);
    assertEquals((await d.execs("plan E done")).length, 1);
    assertEquals((await nextAs(d, "o1")).p.kind, "DISPATCH");
  } finally {
    await d.cleanup();
  }
});

Deno.test("PLAN: a crash after child 1 keeps every child pending until the rerun completes; a failed release is resumable", async () => {
  const { d } = await world();
  try {
    const r = await d.workerNext("w1");
    const file = await writePlan(d, "plan", PLAN_3);
    d.fake.createFailsAt = 2;
    assertEquals((await planDone(d, r.p.id, file)).code, 1);
    assertEquals(d.fake.tasks.get("E.1")?.planned, undefined);
    // the rerun creates the rest and releases, but the second release write fails
    d.fake.markFailsAt = 2;
    const half = await planDone(d, r.p.id, file);
    assertEquals(half.code, 1);
    assert(half.errs.join("\n").includes("could not be released"), half.errs.join("\n"));
    assertEquals(d.fake.tasks.get("E.1")?.planned, true);
    assertEquals(d.fake.tasks.get("E.2")?.planned, undefined);
    assertEquals((await d.execs("plan E done")).length, 0);
    // again: only the unreleased children are written, then the plan is recorded as done
    const markBefore = d.fake.markCalls;
    const done = await planDone(d, r.p.id, file);
    assertEquals(done.code, 0, done.errs.join("\n"));
    assertEquals(d.fake.markCalls - markBefore, 2);
    assertEquals(d.fake.createCalls, 4);
    for (const id of ["E.1", "E.2", "E.3"]) assertEquals(d.fake.tasks.get(id)!.planned, true, id);
    assertEquals((await d.execs("plan E done")).length, 1);
  } finally {
    await d.cleanup();
  }
});

Deno.test("PLAN: a child the plan did not make supersedes the action; nothing is created", async () => {
  const { d } = await world();
  try {
    const r = await d.workerNext("w1");
    d.fake.addChild("E", "E.9"); // made by someone else after the PLAN was issued
    const file = await writePlan(d, "plan", PLAN_3);
    const out = await planDone(d, r.p.id, file);
    assertEquals(out.code, 1);
    assert(out.errs.join("\n").includes("superseded"), out.errs.join("\n"));
    assertEquals(d.fake.createCalls, 0);
    assertEquals((await d.execs("plan E")).length, 0);
    // and `next` no longer issues a PLAN: the epic has a child
    assertEquals((await d.workerNext("w1")).head, "ACTION WAIT task:E.9");
  } finally {
    await d.cleanup();
  }
});

Deno.test("PLAN: an epic that is no longer started is superseded and nothing is created", async () => {
  const { d } = await world();
  try {
    const r = await d.workerNext("w1");
    d.fake.setStatus("E", "Blocked");
    const out = await planDone(d, r.p.id, await writePlan(d, "plan", PLAN_3));
    assertEquals(out.code, 1);
    assert(out.errs.join("\n").includes("superseded"));
    assertEquals(d.fake.createCalls, 0);
  } finally {
    await d.cleanup();
  }
});

Deno.test("CLOSE_EPIC: computed from closed children and merged PRs; the PR is read only once every child is closed", async () => {
  const { d, prs, prCalls } = await world();
  try {
    d.fake.addChild("E", "E.1", { status: "Closed", ref: PR(4) });
    d.fake.addChild("E", "E.2", { status: "InProgress", holder: "worker", assignee: "w2" });
    prs.set(PR(4), "merged");
    assertEquals((await d.workerNext("w1")).head, "ACTION WAIT task:E.2");
    assertEquals(prCalls, [], "no gh call while a child is open");
    d.fake.setStatus("E.2", "Closed");
    d.fake.externalRefs.set("E.2", "not-a-pr"); // not a PR url: does not block
    // an open PR holds the epic, a closed-unmerged one is named, an unreadable one never closes it
    prs.set(PR(4), "open");
    assertEquals((await d.workerNext("w1")).head, "ACTION WAIT pr:4");
    prs.set(PR(4), "closed_unmerged");
    assertEquals((await d.workerNext("w1")).head, "ACTION WAIT pr_closed:4");
    prs.delete(PR(4)); // the port answers unknown
    assertEquals((await d.workerNext("w1")).head, "ACTION WAIT pr_unknown:4");
    const port = d.h.ctx.makePrPort;
    d.h.ctx.makePrPort = undefined;
    assertEquals((await d.workerNext("w1")).head, "ACTION WAIT pr_unknown:4");
    d.h.ctx.makePrPort = () => ({ state: () => Promise.reject(new Error("gh is down")) });
    assertEquals((await d.workerNext("w1")).head, "ACTION WAIT pr_unknown:4"); // never fails next
    d.h.ctx.makePrPort = port;
    prs.set(PR(4), "merged");
    const r = await d.workerNext("w1");
    assertEquals(r.head, "ACTION CLOSE_EPIC E");
    assertEquals(r.p.accepts, ["ok", "failed"]);
    assert(r.p.commands[0].startsWith("baton epic close E --session w1 --state-dir "));
    // run the line: the epic is closed under the action, one intent and one outcome record
    const out = await d.runLine(r.p);
    assertEquals(out.code, 0, out.errs.join("\n"));
    assertEquals(d.fake.tasks.get("E")?.status, "Closed");
    assertEquals((await d.execs("epic close E intent")).length, 1);
    const done = (await d.execs("epic close E")).filter((e) => rec(e).command === "epic close E");
    assertEquals(done.length, 1);
    assertEquals(rec(done[0]).id, r.p.id);
    // idempotent: the same line again writes nothing
    const before = (await d.events()).length;
    const again = await d.runLine(r.p);
    assertEquals(again.code, 0);
    assertEquals((await d.events()).length, before);
    const rep = await d.h.cli("done", r.p.id, "--result", "ok");
    assertEquals(rep.code, 0, rep.errs.join("\n"));
  } finally {
    await d.cleanup();
  }
});

Deno.test("epic close re-verifies at run time: a PR or child that changed since the action was issued refuses, writing nothing", async () => {
  const { d, prs } = await world();
  try {
    d.fake.addChild("E", "E.1", { status: "Closed", ref: PR(4) });
    prs.set(PR(4), "merged");
    const r = await d.workerNext("w1");
    assertEquals(r.head, "ACTION CLOSE_EPIC E");
    const refused = async (why: RegExp) => {
      // (marking the action started is the caller's bookkeeping, not a write of the command)
      const writes = async () => (await d.events()).filter((e) => e.type !== "started").length;
      const before = await writes();
      const out = await d.runLine(r.p);
      assertEquals(out.code, 1, out.lines.join("\n"));
      assert(why.test(out.errs.join("\n")), out.errs.join("\n"));
      assertEquals(d.fake.tasks.get("E")?.status, "InProgress");
      assertEquals(await writes(), before, "nothing was written");
    };
    prs.set(PR(4), "open");
    await refused(/pr:4/);
    prs.set(PR(4), "unknown");
    await refused(/pr_unknown:4/);
    prs.set(PR(4), "merged");
    d.fake.setStatus("E.1", "Open");
    await refused(/task:E\.1/);
    d.fake.setStatus("E.1", "Closed");
    // an epic held by someone else, one that is not an epic, a missing one
    d.fake.tasks.get("E")!.assignee = "w9";
    await refused(/not held by w1/);
    d.fake.tasks.get("E")!.assignee = "w1";
    assertEquals((await d.h.cli("epic", "close", "E.1", "--session", "w1")).code, 1);
    assertEquals((await d.h.cli("epic", "close", "nope", "--session", "w1")).code, 1);
    // an epic with no children is not complete work
    d.fake.tasks.delete("E.1");
    d.fake.parentOf.delete("E.1");
    await refused(/no children yet/);
    // and `done --result ok` without the close having run is refused
    const rep = await d.h.cli("done", r.p.id, "--result", "ok");
    assertEquals(rep.code, 1);
    assert(rep.errs.join("\n").includes("is not closed"));
  } finally {
    await d.cleanup();
  }
});

Deno.test("epic close: a crash after the close -> a rerun completes the record; a close nobody recorded an intent for is refused", async () => {
  const { d, prs } = await world();
  try {
    d.fake.addChild("E", "E.1", { status: "Closed", ref: PR(4) });
    prs.set(PR(4), "merged");
    await d.workerNext("w1");
    // the close applied but its outcome record was lost
    const l = new ActionLog(`${d.stateDir}/actions.jsonl`, d.h.ctx.clock);
    await l.exec({ id: null, session: "w1", command: "epic close E intent", ok: true });
    d.fake.setStatus("E", "Closed");
    const out = await d.h.cli("epic", "close", "E", "--session", "w1");
    assertEquals(out.code, 0, out.errs.join("\n"));
    const done = (await d.execs("epic close E")).filter((e) => rec(e).command === "epic close E");
    assertEquals(done.length, 1);
    // a closed epic with no intent was not closed by this command
    d.fake.add({ id: "F", type: "epic", status: "Closed", holder: "worker", assignee: "w1" });
    const foreign = await d.h.cli("epic", "close", "F", "--session", "w1");
    assertEquals(foreign.code, 1);
    assert(foreign.errs.join("\n").includes("not by a CLOSE_EPIC action"));
  } finally {
    await d.cleanup();
  }
});

Deno.test("an epic is never closed as WORK: done --result done is refused with the route; a stale WORK on it is superseded", async () => {
  const { d } = await world();
  try {
    d.fake.addChild("E", "E.1", { status: "Open" });
    const l = new ActionLog(`${d.stateDir}/actions.jsonl`, d.h.ctx.clock);
    await l.issue({
      id: "legacy-1",
      role: "worker",
      session: "w1",
      task: "E",
      kind: "WORK",
      commands: [],
      accepts: ["done", "blocked:<task>", "question"],
      input: null,
    });
    const out = await d.h.cli("done", "legacy-1", "--result", "done");
    assertEquals(out.code, 1);
    assert(out.errs.join("\n").includes("CLOSE_EPIC"), out.errs.join("\n"));
    assertEquals(d.fake.tasks.get("E")?.status, "InProgress");
    assertEquals((await d.execs("close E")).length, 0);
    // `next` does not print the stale WORK again: it supersedes it and decides anew
    assertEquals((await d.workerNext("w1")).head, "ACTION WAIT task:E.1");
    const done = (await d.events()).find((e) => e.type === "done" && e.id === "legacy-1");
    assertEquals(rec(done!).result, "superseded");
    // an ordinary task is still closed by done
    d.fake.add({ id: "t-1", status: "InProgress", holder: "worker", assignee: "w1" });
    const w = await d.workerNext("w1");
    assertEquals(w.head, "ACTION WORK t-1");
    assertEquals((await d.h.cli("done", w.p.id, "--result", "done")).code, 0);
    assertEquals(d.fake.tasks.get("t-1")?.status, "Closed");
  } finally {
    await d.cleanup();
  }
});

Deno.test("tick wakes the owner for a CLOSE_EPIC, never for a held epic; a stale open one is not a pending decision", async () => {
  const { d, prs } = await world();
  try {
    d.fake.addChild("E", "E.1", { status: "Open" });
    await d.tick();
    assertEquals(d.runtime.notifies, [], "a held epic is not woken");
    d.fake.setStatus("E.1", "Closed");
    d.fake.externalRefs.set("E.1", PR(4));
    prs.set(PR(4), "open");
    await d.tick();
    assertEquals(d.runtime.notifies, [], "an open PR is not woken for");
    prs.set(PR(4), "merged");
    await d.tick();
    assertEquals(d.runtime.notifies, ["h-w1"], "CLOSE_EPIC is actionable");
    // the delivery's input snapshot says what was due (R11(1), R14)
    const delivery = (await d.events()).find((e) => e.type === "delivery") as unknown as {
      decision: string;
      input: { tasks: Record<string, unknown>[] };
    };
    assertEquals(delivery.decision, "CLOSE_EPIC E");
    assertEquals(delivery.input.tasks[0], {
      id: "E",
      status: "InProgress",
      assignee: "AgentA",
      open_blockers: [],
      type: "epic",
      epic_action: "close",
    });
    // issue it, then the PR goes back to open: the open action is stale and no longer wakes
    const r = await d.workerNext("w1");
    assertEquals(r.head, "ACTION CLOSE_EPIC E");
    d.runtime.notifies.length = 0;
    d.runtime.states.set("h-w1", "idle");
    prs.set(PR(4), "open");
    await d.tick();
    assertEquals(d.runtime.notifies, []);
    assertEquals((await d.workerNext("w1")).head, "ACTION WAIT pr:4");
    const done = (await d.events()).find((e) => e.type === "done" && e.id === r.p.id);
    assertEquals(rec(done!).result, "superseded");
  } finally {
    await d.cleanup();
  }
});

Deno.test("worker rollover is refused while the epic has a PLAN due, even with near context", async () => {
  const { d } = await world();
  try {
    await Deno.mkdir(`${d.stateDir}/context`, { recursive: true });
    await Deno.writeTextFile(
      `${d.stateDir}/context/w1.json`,
      JSON.stringify({ observed_at: d.h.ctx.clock().toISOString(), threshold_reached: true }),
    );
    assertEquals((await d.workerNext("w1")).head, "ACTION PLAN E");
    const out = await d.h.cli("worker", "rollover", "--session", "w1", "--reason", "2");
    assertEquals(out.code, 1);
    assertEquals(await d.sessionState("w1"), "working");
    // a held epic (open child) with near context does roll over
    d.fake.addChild("E", "E.1", { status: "Open" });
    assertEquals((await d.workerNext("w1")).head, "ACTION ROLLOVER 2");
  } finally {
    await d.cleanup();
  }
});

Deno.test("an epic waiting on an unknown PR state holds nothing special: reason 2 rolls over like any held epic (bt-rcq.13)", async () => {
  const { d } = await world();
  try {
    // the only child is closed and its ref looks like a PR but is not exact: pr_unknown
    d.fake.addChild("E", "E.1", { status: "Closed", ref: "o/r#12" });
    const first = await d.workerNext("w1");
    assertEquals(first.head, "ACTION WAIT pr_unknown:0", first.lines.join("\n"));
    // without near-context evidence there is no rollover (reason 1 needs nothing held)
    const none = await d.h.cli("worker", "rollover", "--session", "w1", "--reason", "1");
    assertEquals(none.code, 1);
    // with fresh near-context evidence the held epic is released and the successor reads the same facts
    await Deno.mkdir(`${d.stateDir}/context`, { recursive: true });
    await Deno.writeTextFile(
      `${d.stateDir}/context/w1.json`,
      JSON.stringify({ observed_at: d.h.ctx.clock().toISOString(), threshold_reached: true }),
    );
    assertEquals((await d.workerNext("w1")).head, "ACTION ROLLOVER 2");
  } finally {
    await d.cleanup();
  }
});

Deno.test("the orchestrator dispatches a planned child under the worker-held epic and records the EPIC (R11(3))", async () => {
  const { d } = await world();
  try {
    d.fake.addChild("E", "E.1", {
      status: "Open",
      planned: true,
      chain: [{
        id: "E",
        type: "epic",
        status: "InProgress",
        holder: "worker",
        assignee: "w1",
        labels: [],
      }],
    });
    await d.addWorker("w2", "idle", "working");
    const r = await nextAs(d, "o1");
    assertEquals(r.p.kind, "DISPATCH", r.lines.join("\n"));
    const issued = (await d.events()).find((e) =>
      e.type === "issued" && e.id === r.p.id
    ) as unknown as { input: { epic: unknown } };
    assertEquals(issued.input.epic, "E");
  } finally {
    await d.cleanup();
  }
});

// ---- the beads store (a fake bd runner; the real one is the parent's suite) ----------------------

Deno.test("BeadsStore: listChildren reads closed children and their refs, createChild reads back, addBlocker is idempotent", async () => {
  const issue = (id: string, status: string, extra: Record<string, unknown> = {}) => ({
    id,
    title: id,
    status,
    assignee: "",
    labels: [],
    issue_type: "task",
    metadata: {},
    dependencies: [{ id: "E", status: "open", dependency_type: "parent-child" }],
    ...extra,
  });
  const rows = new Map<string, Record<string, unknown>>([
    ["E", issue("E", "in_progress", { issue_type: "epic", dependencies: [] })],
    ["E.1", issue("E.1", "closed", { external_ref: "https://github.com/o/r/pull/3" })],
    ["E.2", issue("E.2", "open", { metadata: { baton_plan: "abc:1" } })],
  ]);
  const calls: string[][] = [];
  let assignOnCreate = "";
  const store = new (await import("../src/store/beads.ts")).BeadsStore({
    beadsDir: "/abs/.beads",
    session: "w1",
    runner: (args) => {
      calls.push(args);
      const ok = (v: unknown) =>
        Promise.resolve({ code: 0, stdout: JSON.stringify(v), stderr: "" });
      if (args[0] === "list") {
        return ok([...rows.keys()].filter((k) => k !== "E" && k !== "E.3").map((id) => ({ id })));
      }
      if (args[0] === "create") {
        rows.set(
          "E.3",
          issue("E.3", "open", {
            metadata: { baton_plan: "abc:2" },
            assignee: assignOnCreate,
          }),
        );
        return ok({ id: "E.3" });
      }
      if (args[0] === "dep") return ok({});
      return ok(args.slice(1).filter((a) => rows.has(a)).map((a) => rows.get(a)));
    },
  });
  const kids = await store.listChildren!("E");
  assertEquals(kids, [
    {
      id: "E.1",
      status: "closed",
      closed: true,
      externalRef: "https://github.com/o/r/pull/3",
      blockers: [],
      assignee: "",
      labels: [],
    },
    {
      id: "E.2",
      status: "open",
      closed: false,
      plan: "abc:1",
      planned: true,
      blockers: [],
      assignee: "",
      labels: [],
    },
  ]);
  // a pending mark is listed (so a resume finds it) but is not planned, and not dispatchable
  rows.set("E.4", issue("E.4", "open", { metadata: { baton_plan_pending: "abc:3" } }));
  const withPending = await store.listChildren!("E");
  const pend = withPending?.find((k) => k.id === "E.4");
  assertEquals([pend?.plan, pend?.planned], ["abc:3", false]);
  assertEquals((await store.getDispatchTask!("E.4"))?.planned, undefined);
  assertEquals((await store.getDispatchTask!("E.2"))?.planned, true);
  rows.delete("E.4");
  const list = calls.find((c) => c[0] === "list")!;
  assert(list.includes("--parent") && list.includes("--all"), list.join(" "));
  assertEquals(await store.listChildren!("nope"), null);
  const id = await store.createChild!("E", {
    title: "-t",
    description: "d",
    labels: ["x", "y"],
    plan: "abc:2",
  });
  assertEquals(id, "E.3");
  const create = calls.find((c) => c[0] === "create")!;
  assertEquals(create.slice(0, 5), ["create", "--title", "-t", "--description", "d"]);
  assert(create.includes("--parent") && create.includes("--no-inherit-labels"));
  assertEquals(create[create.indexOf("--labels") + 1], "x,y");
  // created PENDING only: `baton_plan` (dispatchable) is written by markPlanned
  assertEquals(JSON.parse(create[create.indexOf("--metadata") + 1]), {
    baton_plan_pending: "abc:2",
  });
  // a created child that is not an open, unassigned child of the epic is refused
  assignOnCreate = "orchestrator";
  await assertRejects(() => store.createChild!("E", { title: "t", description: "d", plan: "p" }));
  // the dependency is added once
  rows.set(
    "E.2",
    issue("E.2", "open", {
      dependencies: [{ id: "E.1", status: "closed", dependency_type: "blocks" }],
    }),
  );
  calls.length = 0;
  await store.addBlocker!("E.2", "E.1");
  assertEquals(calls.filter((c) => c[0] === "dep"), []);
  await store.addBlocker!("E.2", "E.9");
  assertEquals(calls.filter((c) => c[0] === "dep"), [["dep", "add", "E.2", "E.9"]]);
});

// ---- R11 --------------------------------------------------------------------------------------

const at = (min: number) => new Date(Date.UTC(2030, 0, 1, 0, min)).toISOString();
const base = (over: Partial<ReportInput> = {}): ReportInput => ({
  now: at(1000),
  events: [],
  audit: [],
  requests: undefined,
  telemetry: undefined,
  sessions: [{ id: "o1", telemetryId: "o1" }],
  ticksObserved: 0,
  supplied: {},
  ...over,
});
const iss = (id: string, over: Partial<IssuedEvent>): IssuedEvent => ({
  type: "issued",
  id,
  role: "worker",
  session: "w1",
  kind: "WAIT",
  commands: [],
  accepts: [],
  input: { tasks: [] },
  issued_at: at(1),
  ...over,
});
const part = (events: LogEvent[], key: string) =>
  (computeReport(base({ events })).find((r) => r.id === "R11")!.evidence[key] as {
    value: string;
  }).value;
const exec = (command: string, id: string | null, ok = true): LogEvent => ({
  type: "exec",
  id,
  session: "w1",
  command,
  at: at(2),
  ok,
});

Deno.test("R11(1): a started epic is a CAN action only while a PLAN or CLOSE_EPIC is due", () => {
  const wait = (epic: Record<string, unknown>, more: Record<string, unknown>[] = []) =>
    iss("w", {
      input: {
        tasks: [
          { id: "E", status: "InProgress", open_blockers: [], type: "epic", ...epic },
          ...more,
        ],
      },
    });
  const k = "1_waitOrStopWithCanAction";
  assertEquals(part([wait({ epic_action: "plan" })], k), "fail");
  assertEquals(part([wait({ epic_action: "close" })], k), "fail");
  assertEquals(part([wait({ epic_action: "none" })], k), "pass");
  // remove the one input: the action is unknown or not recorded -> unknown, never pass
  assertEquals(part([wait({ epic_action: "unknown" })], k), "unknown");
  assertEquals(part([wait({})], k), "unknown");
  // another started task is still a CAN action, whatever the epic says
  const other = { id: "t", status: "InProgress", open_blockers: [] };
  assertEquals(part([wait({ epic_action: "none" }, [other])], k), "fail");
  assertEquals(part([wait({}, [other])], k), "fail");
  // an epic with an open blocker is no CAN action
  assertEquals(part([wait({ epic_action: "none", open_blockers: ["x"] })], k), "pass");
});

Deno.test("R11(2): an epic is closed only under an issued CLOSE_EPIC; an agent's `done` of an epic fails; nothing observed is unknown", () => {
  const k = "2_epicCompletionByAgent";
  const closeIssued = iss("c1", { kind: "CLOSE_EPIC", task: "E", input: {} });
  const closeExec = exec("epic close E", "c1");
  assertEquals(part([closeIssued, closeExec], k), "pass");
  assertEquals(part([closeIssued], k), "unknown"); // remove the exec
  assertEquals(part([], k), "unknown");
  // the exec without its issued action (or with another action's id, or none): closed outside
  assertEquals(part([closeExec], k), "fail");
  assertEquals(part([closeIssued, exec("epic close E", null)], k), "fail");
  assertEquals(
    part([iss("c1", { kind: "CLOSE_EPIC", task: "F", input: {} }), closeExec], k),
    "fail",
  );
  assertEquals(part([iss("c1", { kind: "WAIT" }), closeExec], k), "fail");
  // an agent's WORK done of a task its snapshot says is an epic
  const work = iss("w1", {
    kind: "WORK",
    task: "E",
    input: { tasks: [{ id: "E", status: "InProgress", open_blockers: [], type: "epic" }] },
  });
  assertEquals(part([work, exec("close E", "w1")], k), "fail");
  // an ordinary task's done is not an epic completion
  const plain = iss("w2", {
    kind: "WORK",
    task: "t",
    input: { tasks: [{ id: "t", status: "InProgress", open_blockers: [] }] },
  });
  assertEquals(part([plain, exec("close t", "w2")], k), "unknown");
  // a failed close is not a completion, and neither is the intent record alone
  assertEquals(part([closeIssued, exec("epic close E", "c1", false)], k), "unknown");
  assertEquals(part([closeIssued, exec("epic close E intent", "c1")], k), "unknown");
});

/** A beads export that knows `tasks` (no parents: the dispatch records name the EPIC). */
const beadsOf = (tasks: string[]) =>
  tasks.map((id, i) =>
    JSON.stringify({
      seq: i + 1,
      ts: at(0),
      op: "create",
      issue_id: id,
      issue: { status: "open", issue_type: "task" },
    })
  ).join("\n");
const tasksOf = (events: LogEvent[]) =>
  events.flatMap((e) => e.type === "issued" && e.kind === "DISPATCH" && e.task ? [e.task] : []);

Deno.test("R11(3): at most 3 dispatches per epic; PLAN is not counted; an unrecorded epic is unknown, never a pass", () => {
  const k = "3_supportActionsPerEpic";
  const dp = (id: string, epic: unknown) =>
    iss(id, {
      kind: "DISPATCH",
      role: "orchestrator",
      session: "o1",
      task: `t.${id}`,
      input: epic === undefined ? {} : { epic },
    });
  const value = (events: LogEvent[]) =>
    (computeReport(base({ events, beadsEvents: beadsOf(tasksOf(events)) }))
      .find((r) => r.id === "R11")!.evidence[k] as { value: string }).value;
  const three = [dp("a", "E"), dp("b", "E"), dp("c", "E")];
  assertEquals(value(three), "pass");
  // without the beads events nothing is a pass
  assertEquals(part(three, k), "unknown");
  assertEquals(value([...three, dp("d", "E")]), "fail");
  // another epic has its own count
  assertEquals(value([...three, dp("d", "F")]), "pass");
  // remove one input: an action with no recorded epic -> unknown (a fail elsewhere still wins)
  assertEquals(value([...three, dp("d", undefined)]), "unknown");
  assertEquals(value([...three, dp("d", "E"), dp("e", undefined)]), "fail");
  // an action of a task with no epic (null) is counted nowhere; with nothing else: unknown
  assertEquals(value([dp("a", null)]), "unknown");
  assertEquals(value([...three, dp("a2", null)]), "pass");
  assertEquals(value([]), "unknown");
  // an action that was superseded never ran
  const withSuperseded: LogEvent[] = [
    ...three,
    dp("d", "E"),
    { type: "done", id: "d", done_at: at(3), result: "superseded" },
  ];
  assertEquals(value(withSuperseded), "pass");
  // ... unless a successful exec is recorded under its id: the dispatch ran, its `next` just came
  // before the report (its task had already left the queue)
  assertEquals(value([...withSuperseded, exec("dispatch t.d --to w1", "d")]), "fail");
  // a failed exec under that id is not a run
  assertEquals(value([...withSuperseded, exec("dispatch t.d --to w1", "d", false)]), "pass");
});

/** The R11 (3) evidence with the evaluator's `--container-epic` names and `--since`. */
const perEpicPart = (events: LogEvent[], over: Partial<ReportInput> = {}) =>
  computeReport(base({ events, ...over })).find((r) => r.id === "R11")!
    .evidence["3_supportActionsPerEpic"] as Record<string, unknown>;

/** Four orchestrator DISPATCHes of children of `epic`, two days apart. */
const fourOf = (epic: string) =>
  [0, 2, 4, 6].map((day) =>
    iss(`${epic}-${day}`, {
      role: "orchestrator",
      session: "o1",
      kind: "DISPATCH",
      task: `${epic}.${day}`,
      input: { epic },
      issued_at: at(day * 24 * 60),
    })
  );

Deno.test("R11(3): the limit is over the EPIC's whole life; --since does not window it", () => {
  for (const since of [undefined, at(5 * 24 * 60)]) {
    const p = perEpicPart(fourOf("E"), { since });
    assertEquals([p.value, p.perEpic, p.over], ["fail", { E: 4 }, ["E"]]);
  }
});

Deno.test("R11(3): a named container EPIC no worker held is left out and listed; an unnamed one fails", () => {
  const events = [
    ...fourOf("bin"),
    iss("f", { kind: "DISPATCH", role: "orchestrator", task: "F.1", input: { epic: "F" } }),
  ];
  assertEquals(perEpicPart(events).value, "fail");
  const beadsEvents = beadsOf(tasksOf(events));
  const p = perEpicPart(events, { containerEpics: ["bin"], beadsEvents });
  assertEquals([p.value, p.perEpic, p.over], ["pass", { F: 1 }, []]);
  assertEquals(p.leftOutContainerEpics, [{
    epic: "bin",
    count: 4,
    reason: "named with --container-epic and never held by a worker",
  }]);
  // nothing left to count: unknown, never a pass
  assertEquals(perEpicPart(fourOf("bin"), { containerEpics: ["bin"] }).value, "unknown");
});

Deno.test("R11(3): an EPIC a worker ever held is counted even when named a container", () => {
  const superseded: LogEvent = { type: "done", id: "h", done_at: at(3), result: "superseded" };
  const epicTask = { id: "E", status: "Open", open_blockers: [], type: "epic" };
  const own = iss("h", { kind: "DISPATCH", role: "orchestrator", task: "E", input: {} });
  const evidence: [string, LogEvent[]][] = [
    ["an issued DISPATCH of it", [{ ...own, input: { epic: "E" } }]],
    ["a dispatch run by hand", [exec("dispatch E --to w1", null)]],
    ["a superseded DISPATCH that ran", [own, superseded, exec("dispatch E --to w1", "h")]],
    ["an issued PLAN", [iss("h", { kind: "PLAN", task: "E", input: { epic: "E" } })]],
    ["a PLAN exec", [exec("plan E intent", null)]],
    ["an issued CLOSE_EPIC", [iss("h", { kind: "CLOSE_EPIC", task: "E", input: {} })]],
    ["a worker's snapshot", [iss("h", { input: { tasks: [epicTask] } })]],
  ];
  for (const [why, more] of evidence) {
    const p = perEpicPart([...fourOf("E"), ...more], { containerEpics: ["E"] });
    assertEquals(p.value, "fail", why);
    assertEquals(p.namedContainerButCountedAsWorkerHeld, ["E"], why);
    assertEquals(p.leftOutContainerEpics, undefined, why);
  }
  // no evidence: a DISPATCH that never ran, a failed exec, an orchestrator's snapshot
  const none: LogEvent[][] = [
    [{ ...own, input: { epic: null } }, superseded],
    [exec("dispatch E --to w1", null, false)],
    [iss("h", { role: "orchestrator", input: { tasks: [epicTask] } })],
  ];
  for (const more of none) {
    const p = perEpicPart([...fourOf("E"), ...more], { containerEpics: ["E"] });
    assertEquals(p.namedContainerButCountedAsWorkerHeld, undefined);
    assertEquals(p.perEpic, {});
  }
});

Deno.test("R11(3): report --container-epic is repeatable, takes task ids and reaches the row", async () => {
  const dir = await tempDir();
  try {
    const log = new ActionLog(`${dir}/actions.jsonl`, () => new Date(at(1)));
    for (const epic of ["bin", "bin2"]) {
      await log.issue({
        id: `d-${epic}`,
        role: "orchestrator",
        session: "o1",
        kind: "DISPATCH",
        task: `${epic}.1`,
        commands: [],
        accepts: [],
        input: { epic },
      });
    }
    const out: string[] = [];
    const errs: string[] = [];
    const ctx: CliContext = {
      out: (l) => out.push(l),
      err: (l) => errs.push(l),
      env: () => undefined,
      clock: () => new Date(at(5)),
      newId: () => "a-new",
      makeStore: () => {
        throw new Error("no store");
      },
    };
    const report = ["report", "--state-dir", dir];
    assertEquals(await run([...report, "--container-epic", "a b"], ctx), 2);
    assert(errs.join("\n").includes("--container-epic"), errs.join("\n"));
    out.length = 0;
    const named = [...report, "--container-epic", "bin", "--container-epic", "bin2"];
    assertEquals(await run(named, ctx), 0, errs.join("\n"));
    const r11 = (JSON.parse(out[0]) as ReturnType<typeof JSON.parse>).rows
      .find((r: { id: string }) => r.id === "R11");
    assertEquals(
      r11.evidence["3_supportActionsPerEpic"].leftOutContainerEpics.map(
        (e: { epic: string }) => e.epic,
      ),
      ["bin", "bin2"],
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

// ---- review fix 1: locks, parallel PR reads, PR-looking refs, PLAN blocker and text ------------------

Deno.test("prOfRef: a ref that looks like a PR but is not exact is a PR of unknown state; a non-PR ref is no PR", () => {
  const shapes: [string, boolean][] = [
    ["https://github.com/o/r/pull/12/", true], // trailing slash
    ["https://github.com/o/r/pull/12#issuecomment-1", true], // fragment
    ["http://github.com/o/r/pull/12", true], // http
    ["github.com/o/r/pull/12", true], // no scheme
    ["o/r#12", true],
    ["#12", true],
    ["https://github.com/o/r/issues/12", true], // a github.com link that is not a PR URL
    ["ABC-123", false], // a Jira key
    ["not-a-pr", false],
    ["", false],
  ];
  for (const [ref, isPr] of shapes) {
    const p = prOfRef(ref);
    assertEquals(p !== undefined, isPr, ref);
    if (p) {
      assertEquals(p.state, "unknown", ref);
      assertEquals(p.n, 0, ref);
      assertEquals(p.url, ref);
    }
  }
  // the exact URL stays exact (its state is read later)
  assertEquals(prOfRef("https://github.com/o/r/pull/12"), {
    url: "https://github.com/o/r/pull/12",
    n: 12,
  });
  assertEquals(
    epicVerdict("E", {
      children: [{ id: "E.1", closed: true, pr: prOfRef("https://github.com/o/r/pull/12/") }],
    }),
    { kind: "wait", source: "pr_unknown:0" },
  );
});

Deno.test("a closed child whose ref looks like a PR holds the epic as pr_unknown and calls no gh; a Jira key does not", async () => {
  const { d, prCalls } = await world();
  try {
    d.fake.addChild("E", "E.1", { status: "Closed", ref: "ABC-123" });
    d.fake.addChild("E", "E.2", { status: "Closed", ref: `${PR(4)}/` });
    assertEquals((await d.workerNext("w1")).head, "ACTION WAIT pr_unknown:0");
    assertEquals(prCalls, []);
    d.fake.externalRefs.set("E.2", "ABC-124");
    assertEquals((await d.workerNext("w1")).head, "ACTION CLOSE_EPIC E");
  } finally {
    await d.cleanup();
  }
});

Deno.test("readPrStates: all reads start together; one that hangs past the deadline is unknown; a throw is unknown", async () => {
  let running = 0;
  let peak = 0;
  const port = {
    async state(url: string): Promise<PrState> {
      running++;
      peak = Math.max(peak, running);
      try {
        if (url.endsWith("/9")) return await new Promise<PrState>(() => {}); // never answers
        await new Promise((r) => setTimeout(r, 20));
        if (url.endsWith("/8")) throw new Error("boom");
        return "merged";
      } finally {
        running--;
      }
    },
  };
  const urls = [1, 2, 3, 4, 8, 9].map(PR);
  const t0 = Date.now();
  const got = await readPrStates(port, urls, 150);
  assertEquals(peak, 6, "all six were in flight at once");
  assert(Date.now() - t0 < 1000);
  assertEquals(
    [...got.entries()].map(([u, s]) => `${u.slice(-1)}:${s}`),
    ["1:merged", "2:merged", "3:merged", "4:merged", "8:unknown", "9:unknown"],
  );
  assertEquals([...(await readPrStates(undefined, [PR(1)])).values()], ["unknown"]);
});

Deno.test("epic close: a PR read that hangs is unknown after the deadline and the epic stays open", async () => {
  const { d, prs } = await world();
  try {
    d.fake.addChild("E", "E.1", { status: "Closed", ref: PR(4) });
    prs.set(PR(4), "merged");
    const r = await d.workerNext("w1");
    assertEquals(r.head, "ACTION CLOSE_EPIC E");
    d.h.ctx.prDeadlineMs = 30;
    d.h.ctx.makePrPort = () => ({ state: () => new Promise<PrState>(() => {}) });
    const out = await d.runLine(r.p);
    assertEquals(out.code, 1);
    assert(/pr_unknown:4/.test(out.errs.join("\n")), out.errs.join("\n"));
    assertEquals(d.fake.tasks.get("E")?.status, "InProgress");
    assertEquals((await d.execs("epic close E")).length, 0);
  } finally {
    await d.cleanup();
  }
});

Deno.test("epic close takes the dispatch lock first, then the gate lock; neither is left held on a refusal", async () => {
  const { d, prs } = await world();
  try {
    d.fake.addChild("E", "E.1", { status: "Closed", ref: PR(4) });
    prs.set(PR(4), "merged");
    const r = await d.workerNext("w1");
    d.h.ctx.gateLock = { pollMs: 1, polls: 3 };
    const dispatch = `${d.stateDir}/locks/dispatch.lock`;
    const gate = `${d.stateDir}/locks/gate.lock`;
    const held = await acquireDirLock({ dir: dispatch, what: "test dispatch" });
    const before = (await d.events()).filter((e) => e.type !== "started").length;
    const out = await d.runLine(r.p);
    assertEquals(out.code, 1);
    assert(out.errs.join("\n").includes("dispatch lock"), out.errs.join("\n"));
    assertEquals((await d.events()).filter((e) => e.type !== "started").length, before);
    await held();
    // the gate lock held: refused on the gate lock, and the dispatch lock it had taken is released
    const heldGate = await acquireDirLock({ dir: gate, what: "test gate" });
    const out2 = await d.runLine(r.p);
    assertEquals(out2.code, 1);
    assert(out2.errs.join("\n").includes("gate lock"), out2.errs.join("\n"));
    await (await acquireDirLock({ dir: dispatch, what: "test dispatch again" }))();
    await heldGate();
    d.h.ctx.gateLock = { pollMs: 2, polls: 2000 };
    assertEquals((await d.runLine(r.p)).code, 0);
    assertEquals(d.fake.tasks.get("E")?.status, "Closed");
    // both locks are free after a success
    await (await acquireDirLock({ dir: dispatch, what: "d" }))();
    await (await acquireDirLock({ dir: gate, what: "g" }))();
  } finally {
    await d.cleanup();
  }
});

Deno.test("PLAN takes the dispatch lock first, then the gate lock; a held lock refuses it, nothing is created", async () => {
  const { d } = await world();
  try {
    const r = await d.workerNext("w1");
    const file = await writePlan(d, "plan", PLAN_3);
    d.h.ctx.gateLock = { pollMs: 1, polls: 3 };
    const dispatch = `${d.stateDir}/locks/dispatch.lock`;
    const gate = `${d.stateDir}/locks/gate.lock`;
    const held = await acquireDirLock({ dir: dispatch, what: "test dispatch" });
    const a = await planDone(d, r.p.id, file);
    assertEquals(a.code, 1);
    assert(a.errs.join("\n").includes("dispatch lock"), a.errs.join("\n"));
    assertEquals(d.fake.createCalls, 0);
    await held();
    const heldGate = await acquireDirLock({ dir: gate, what: "test gate" });
    const b = await planDone(d, r.p.id, file);
    assertEquals(b.code, 1);
    assert(b.errs.join("\n").includes("gate lock"), b.errs.join("\n"));
    assertEquals(d.fake.createCalls, 0);
    // the dispatch lock taken first was let go again
    await (await acquireDirLock({ dir: dispatch, what: "test dispatch again" }))();
    await heldGate();
    d.h.ctx.gateLock = { pollMs: 2, polls: 2000 };
    assertEquals((await planDone(d, r.p.id, file)).code, 0);
    assertEquals(d.fake.createCalls, 3);
    await (await acquireDirLock({ dir: dispatch, what: "d" }))();
    await (await acquireDirLock({ dir: gate, what: "g" }))();
  } finally {
    await d.cleanup();
  }
});

Deno.test("PLAN is refused while the epic has an open blocker; the action stays open and nothing is created", async () => {
  const { d } = await world();
  try {
    const r = await d.workerNext("w1");
    d.fake.tasks.get("E")!.openBlockers = ["X.1"];
    const out = await planDone(d, r.p.id, await writePlan(d, "plan", PLAN_3));
    assertEquals(out.code, 1);
    assert(out.errs.join("\n").includes("open blocker"), out.errs.join("\n"));
    assert(out.errs.join("\n").includes("the action stays open"), out.errs.join("\n"));
    assertEquals(d.fake.createCalls, 0);
    assertEquals((await d.execs("plan E")).length, 0);
  } finally {
    await d.cleanup();
  }
});

Deno.test("the PLAN print tells the owner to send the SAME file again once a partial plan exists", async () => {
  const { d } = await world();
  try {
    const r = await d.workerNext("w1");
    assert(!r.lines.join("\n").includes("SAME file"), "a fresh PLAN has no such line");
    d.fake.createFailsAt = 2;
    assertEquals((await planDone(d, r.p.id, await writePlan(d, "plan", PLAN_3))).code, 1);
    const again = await d.workerNext("w1");
    assertEquals(again.head, "ACTION PLAN E  (still open: same action as before)");
    const text = again.lines.join("\n");
    assert(text.includes("partial plan") && text.includes("SAME file again"), text);
  } finally {
    await d.cleanup();
  }
});
