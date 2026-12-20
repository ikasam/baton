// Parser/mapping tests against real `bd show --json` outputs (src/store/testdata).
import { assert, assertEquals, assertThrows } from "./deps.ts";
import {
  fromWho,
  type Identity,
  openBlockers,
  parseListIds,
  parseShow,
  planUpdate,
  toTaskState,
  toWho,
} from "../src/store/beads_parse.ts";
import { applyTask, violatedInvariants } from "../src/core/task.ts";

const id: Identity = { session: "w1", user: "user", orchestrator: "orchestrator" };

async function load(name: string) {
  const text = await Deno.readTextFile(
    new URL(`../src/store/testdata/${name}.json`, import.meta.url),
  );
  return parseShow(text);
}

Deno.test("hooked task with a needs-reply label", async () => {
  const [issue] = await load("show_hooked");
  const s = toTaskState(issue, id);
  assertEquals(
    [s.status, s.assignee, s.started, s.needs_reply, s.open_blocker, s.snoozed],
    ["Hooked", "AgentA", false, true, false, false],
  );
});

Deno.test("comment_count is read when bd gives an integer, left out otherwise (bt-1up)", () => {
  const row = (extra: Record<string, unknown>) =>
    parseShow(JSON.stringify([{ id: "t-1", status: "open", ...extra }]))[0];
  assertEquals(row({ comment_count: 3 }).commentCount, 3);
  assertEquals(row({}).commentCount, undefined);
  assertEquals(row({ comment_count: "3" }).commentCount, undefined);
});

Deno.test("open blocker is a non-closed blocks dependency; a closed one does not count", async () => {
  const [open] = await load("show_hooked_open_blocker");
  assertEquals(openBlockers(open).length, 1);
  assertEquals(toTaskState(open, id).open_blocker, true);
  const [closed] = await load("show_hooked_closed_blocker");
  assertEquals(openBlockers(closed), []);
  assertEquals(toTaskState(closed, id).open_blocker, false);
});

Deno.test("bd show --include-dependents: the dependents list is read; absent otherwise", async () => {
  const [issue] = await load("show_with_dependents");
  assertEquals(
    issue.dependents?.map((d) => [d.type, d.status]),
    [["blocks", "hooked"], ["blocks", "open"]],
  );
  assert(issue.dependents!.every((d) => d.id.startsWith("t-")));
  assertEquals(issue.dependencies, []);
  const [plain] = await load("show_hooked");
  assertEquals(plain.dependents, undefined);
});

Deno.test("in_progress with metadata status_started=true (stored as a boolean)", async () => {
  const [issue] = await load("show_in_progress_started");
  const s = toTaskState(issue, id);
  assertEquals([s.status, s.started, s.needs_reply], ["InProgress", true, false]);
  assertEquals(violatedInvariants(s), []);
});

Deno.test("blocked with wake_to naming another worker maps to AgentB", async () => {
  const [issue] = await load("show_blocked_wake_to");
  assertEquals(toTaskState(issue, id).wake_to, "AgentB");
});

Deno.test("deferred maps to snoozed; closed maps to Closed", async () => {
  const [d] = await load("show_deferred");
  const ds = toTaskState(d, id);
  assertEquals([ds.status, ds.snoozed], ["Deferred", true]);
  assert(d.deferUntil);
  const [c] = await load("show_closed");
  assertEquals(toTaskState(c, id).status, "Closed");
});

Deno.test("list rows give ids", async () => {
  const text = await Deno.readTextFile(
    new URL("../src/store/testdata/list_all.json", import.meta.url),
  );
  assert(parseListIds(text).length >= 1);
});

Deno.test("unknown status and malformed metadata fail loudly", async () => {
  const [issue] = await load("show_hooked");
  assertThrows(
    () => toTaskState({ ...issue, status: "pinned" }, id),
    Error,
    "unknown beads status",
  );
  assertThrows(
    () => toTaskState({ ...issue, metadata: { status_started: "maybe" } }, id),
    Error,
    "status_started",
  );
});

Deno.test("who mapping is relative to the acting session", () => {
  assertEquals(
    ["", "w1", "user", "orchestrator", "w2"].map((n) => toWho(n, id)),
    ["NoOne", "AgentA", "User", "Orch", "AgentB"],
  );
  assertEquals(fromWho("AgentA", id), "w1");
  assertEquals(fromWho("NoOne", id), "");
  assertThrows(() => fromWho("AgentB", id));
});

Deno.test("planUpdate guards on the status/assignee read and writes only changed fields", async () => {
  const [issue] = await load("show_hooked");
  const cur = toTaskState(issue, id);
  const res = applyTask(cur, { name: "start", params: { actor: "AgentA" } });
  assert(res.ok);
  const plan = planUpdate(issue, cur, res.state, id);
  assertEquals(plan.args, [
    "update",
    issue.id,
    "--if-status",
    "hooked",
    "--if-assignee",
    "w1",
    "-s",
    "in_progress",
    "--set-metadata",
    "status_started=true",
    "--remove-label",
    "needs-reply",
  ]);
  assertEquals(planUpdate(issue, cur, cur, id).empty, true);
});
