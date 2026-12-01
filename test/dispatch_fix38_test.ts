// Regression tests for review 6: the Claude session id of a dispatched worker, a retry after a
// delivered bootstrap whose handoff failed, and the delivery time of the bootstrap record.
import { assert, assertEquals } from "./deps.ts";
import { ActionLog } from "../src/log/actions.ts";
import { SessionRegistry } from "../src/log/sessions.ts";
import type { SessionRecord } from "../src/log/sessions.ts";
import type { TaskStore } from "../src/store/port.ts";
import { transcriptPathFor } from "../src/audit/transcript.ts";
import { claudeArgs } from "../src/runtime/herdr/adapter.ts";
import { buildResumeSpec } from "../src/runtime/resume.ts";
import { tempDir } from "./scratch_db.ts";
import { FakeRuntime, FakeStore, harness } from "./dispatch_support.ts";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const FIXED = "11111111-2222-4333-8444-555555555555";
const CREATE = ["--create", "--model", "sonnet", "--cwd", "/w"];

async function setup(wrap?: (s: TaskStore) => TaskStore) {
  const stateDir = await tempDir();
  const registry = new SessionRegistry(`${stateDir}/sessions.json`);
  const runtime = new FakeRuntime(registry);
  const store = new FakeStore();
  const h = harness({
    stateDir,
    beadsDir: "/beads-fake",
    makeStore: (o) => wrap ? wrap(store.forSession(o.session)) : store.forSession(o.session),
    runtime,
  });
  const log = new ActionLog(`${stateDir}/actions.jsonl`, h.ctx.clock);
  return {
    stateDir,
    registry,
    runtime,
    store,
    h,
    log,
    dispose: () => Deno.remove(stateDir, { recursive: true }),
  };
}

const dispatch = (s: Awaited<ReturnType<typeof setup>>) =>
  s.h.cli("dispatch", "t-1", "--to", "w-1", ...CREATE);

// ---- (1) the Claude session id ------------------------------------------------------

Deno.test("fix38 (1): dispatch --create gives the worker a UUID Claude session id the transcript lookup uses", async () => {
  const s = await setup();
  try {
    s.h.ctx.newUuid = () => FIXED;
    s.store.add({ id: "t-1" });
    const r = await dispatch(s);
    assertEquals(r.code, 0, r.errs.join("\n"));
    const rec = (await s.registry.get("w-1"))!;
    assertEquals(rec.env["CLAUDE_SESSION_ID"], FIXED);
    assertEquals(s.runtime.created[0].env["CLAUDE_SESSION_ID"], FIXED);
    const path = transcriptPathFor(rec, "/cfg");
    assert(path.endsWith(`/${FIXED}.jsonl`), path);
    assert(!path.includes("w-1.jsonl"), path);
    // the spawn argv names that session id, and a resume uses the same id
    assertEquals(claudeArgs(s.runtime.created[0]).slice(0, 2), ["--session-id", FIXED]);
    const resumed = buildResumeSpec(rec, () => undefined);
    assertEquals(claudeArgs(resumed).slice(0, 2), ["--resume", FIXED]);
  } finally {
    await s.dispose();
  }
});

Deno.test("fix38 (1): the default id is a random UUID, and the adapter ignores a non-UUID id", () => {
  const spec = (id: string, env: Record<string, string>) => ({
    id,
    cwd: "/w",
    env,
    model: "",
    agent_definition: "",
    role: "worker",
  });
  assertEquals(claudeArgs(spec("w-1", {})), []);
  assertEquals(claudeArgs(spec("w-1", { CLAUDE_SESSION_ID: "not-a-uuid" })), []);
  assertEquals(claudeArgs(spec(FIXED, {})), ["--session-id", FIXED]);
  assert(UUID_RE.test(crypto.randomUUID()));
});

// ---- (2) a retry after a delivered bootstrap whose handoff failed ----------------------

Deno.test("fix38 (2): a retry whose create answers `none` continues to the handoff when the bootstrap was delivered", async () => {
  let failOnce = true;
  const s = await setup((st) => ({
    ...st,
    apply: (id, action) => {
      if (action.name === "handoff" && failOnce) {
        failOnce = false;
        return Promise.resolve({ ok: false as const, reason: "transient failure" });
      }
      return st.apply(id, action);
    },
  }));
  try {
    s.runtime.idempotentCreate = true;
    s.store.add({ id: "t-1" });
    const first = await dispatch(s);
    assertEquals(first.code, 1);
    assertEquals(s.store.tasks.get("t-1")!.assignee, "");
    const retry = await dispatch(s);
    assertEquals(retry.code, 0, retry.errs.join("\n"));
    assertEquals(s.store.tasks.get("t-1")!.assignee, "w-1");
    assertEquals((await s.registry.get("w-1"))?.state, "working");
    const ev = (await s.log.events()).filter((e) =>
      e.type === "exec" && e.command.startsWith("bootstrap_delivered ")
    );
    assertEquals(ev.length, 1, "recorded once, by the create that delivered");
  } finally {
    await s.dispose();
  }
});

Deno.test("fix38 (2): `none` without a recorded delivery stays a refusal and the worker stays planned", async () => {
  const s = await setup();
  try {
    s.runtime.idempotentCreate = true;
    const rec: SessionRecord = {
      id: "w-1",
      runtime: "fake",
      handle: "h-w-1",
      cwd: "/w",
      env: {},
      model: "m",
      agent_definition: "",
      role: "worker",
      state: "planned",
    };
    await s.registry.upsert(rec);
    s.runtime.states.set("h-w-1", "idle");
    s.store.add({ id: "t-1" });
    const r = await dispatch(s);
    assertEquals(r.code, 1);
    assert(r.errs.join("\n").includes("not delivered"), r.errs.join("\n"));
    assertEquals(s.store.tasks.get("t-1")!.assignee, "");
    assertEquals((await s.registry.get("w-1"))?.state, "planned");
  } finally {
    await s.dispose();
  }
});

// ---- (3) delivered_at is taken before create --------------------------------------------

Deno.test("fix38 (3): the bootstrap delivery is stamped before create runs", async () => {
  const s = await setup();
  try {
    const t = { ms: Date.UTC(2026, 11, 2, 10, 0, 0) };
    s.h.ctx.clock = () => new Date(t.ms);
    s.runtime.onCreate = () => {
      t.ms += 60_000; // create takes a minute; its transcript turn lands in that minute
    };
    s.store.add({ id: "t-1" });
    const r = await dispatch(s);
    assertEquals(r.code, 0, r.errs.join("\n"));
    const log = new ActionLog(`${s.stateDir}/actions.jsonl`, s.h.ctx.clock);
    const d = (await log.events()).find((e) => e.type === "delivery" && e.channel === "dispatch");
    assert(d && d.type === "delivery");
    assertEquals(d.delivered_at, new Date(Date.UTC(2026, 11, 2, 10, 0, 0)).toISOString());
  } finally {
    await s.dispose();
  }
});
